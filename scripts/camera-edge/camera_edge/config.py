"""本机服务配置与授权文件边界。只有管理员显式登记的通道允许建立连接。"""

import fcntl
import hashlib
import json
import os
import re
import stat
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from .archive import ArchiveConfig, parse_archive
from .network import normalize_mac
from .sources import Source, device_key, parse_source, xiaomi_accounts

GATEWAY_HASH = "4446615151954aa0dd107f69f93cbc643058d891c685c02ac93c385c67c5b922"
MAX_CONFIG = 64 * 1024  # 单个本机配置的字节上限。


@dataclass(frozen=True)
class RecoveryPolicy:
    """管理员在本机确认的设备网卡与握手策略，缺省保持原有手工绑定行为。"""

    mac: str = field(repr=False)
    require_firewall: bool


@dataclass(frozen=True)
class Channel:
    """管理员指定的固定通道与期望档位，独立于地址和厂商昵称。"""

    id: str
    source_id: str
    fps: int
    entrance: bool
    archive: bool
    recovery: RecoveryPolicy | None = None


@dataclass(frozen=True)
class Settings:
    """本轮服务的不可变配置。授权文件可由独立命令撤销或替换。"""

    home: Path
    channels: dict[str, Channel]
    archive: ArchiveConfig | None


def private_dir(path: Path, create: bool = False) -> None:
    """校验授权或通信目录归属和访问范围，需要时仅创建专用目录。"""
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("需使用本账号独占的 0700 目录")


def _unique(items: list[tuple[str, object]]) -> dict[str, object]:
    """拒绝同一对象中重名的配置键，防止覆盖授权选项。"""
    result = dict(items)
    if len(result) != len(items):
        raise ValueError("JSON 字段重复")
    return result


def read_private(path: Path) -> dict[str, object]:
    """只读本用户私有的常规文件，避免读链接、管道和超大输入。"""
    fd = os.open(path, os.O_NOFOLLOW | os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077 or info.st_size > MAX_CONFIG):
            raise ValueError("配置须为本账号的 0600 小文件")
        data = json.loads(file.read(MAX_CONFIG + 1), object_pairs_hook=_unique)
        if not isinstance(data, dict):
            raise TypeError("配置须为 JSON 对象")
        return data


def slug(value: object) -> str:
    """通道别名只接受无路径语义的短标识。"""
    if not isinstance(value, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,47}", value):
        raise ValueError("标识格式错误")
    return value


def load_settings(home: Path) -> Settings:
    """解析授权清单，逐项校验采样频率、业务优先级及录像双重开关。"""
    private_dir(home)
    doc = read_private(home / "edge.json")
    rows = doc.get("channels")
    if doc.keys() - {"channels", "archive"} or not isinstance(rows, list) or not 1 <= len(rows) <= 64:
        raise ValueError("需要 1–64 个通道")
    channels: dict[str, Channel] = {}
    for row in rows:
        if not isinstance(row, dict) or row.keys() - {"id", "source_id", "fps", "entrance", "archive", "recovery"}:
            raise ValueError("通道配置无效")
        key = slug(row.get("id"))
        fps = row.get("fps", 5)
        entrance, archive = row.get("entrance", False), row.get("archive", False)
        if key in channels or type(fps) is not int or not 1 <= fps <= 10:
            raise ValueError("通道重复或帧率超出范围")
        if not isinstance(entrance, bool) or not isinstance(archive, bool):
            raise TypeError("入口和录像选项须为布尔值")
        policy = None
        if "recovery" in row:
            rule = row["recovery"]
            if (not isinstance(rule, dict) or rule.keys() != {"mac", "firewall"}
                    or rule["firewall"] not in ("cs2", "none")):
                raise ValueError("地址恢复需要已确认的单播 MAC 和握手策略")
            policy = RecoveryPolicy(normalize_mac(rule["mac"]), rule["firewall"] == "cs2")
        channels[key] = Channel(key, slug(row.get("source_id")), fps, entrance, archive, policy)
    recording = doc.get("archive")
    if "archive" in doc and not isinstance(recording, dict):
        raise ValueError("录像配置格式错误")
    if any(c.archive for c in channels.values()) != ("archive" in doc):
        raise ValueError("录像须同时配置卷与启用通道")
    return Settings(home, channels, parse_archive(recording) if isinstance(recording, dict) else None)


def binding(settings: Settings, key: str) -> Path:
    """从已登记通道推导私有绑定路径，拒绝配置外的设备访问。"""
    if key not in settings.channels:
        raise ValueError("未登记的通道")
    return settings.home / f"{key}.source.json"


@dataclass(frozen=True)
class Access:
    """本轮授权状态。比较状态、文件版本及内容，原始数据不参与显示。"""

    state: str
    revision: str = ""
    data: dict[str, object] = field(default_factory=dict, repr=False)


def inspect_bindings(settings: Settings) -> dict[str, Access]:
    """分别校验所有私有来源，拒绝别名冲突和重复取流，保留同一次读取的授权快照。"""
    states: dict[str, Access] = {}
    seen: dict[str, str] = {}
    accounts: list[Source] = []
    for key in settings.channels:
        try:
            path = binding(settings, key)
            revision = path.lstat().st_ctime_ns
            data = read_private(path)
            source = parse_source(data)
            if settings.channels[key].recovery and source.kind != "xiaomi":
                raise ValueError("自动换址仅适用于米家来源")
            xiaomi_accounts([*accounts, source])
            if source.identity in seen:
                states[key] = states[seen[source.identity]] = Access("duplicate")
                continue
            seen[source.identity] = key
            accounts.append(source)
            states[key] = Access("bound", str(revision), data)
        except FileNotFoundError:
            states[key] = Access("unbound")
        except PermissionError:
            states[key] = Access("auth_required")
        except (OSError, ValueError, TypeError, RecursionError):
            states[key] = Access("invalid")
    return states


@contextmanager
def _binding_lock(settings: Settings) -> Iterator[None]:
    """绑定、撤销与自动提交共用目录锁。锁忙立即中止，避免阻塞其他通道。"""
    fd = os.open(settings.home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def validate_binding(
    settings: Settings, key: str, data: dict[str, object], *, check_address: bool = False,
) -> None:
    """校验来源契约，防止不同设备错误共享端点或同一镜头重复拉流。"""
    incoming = parse_source(data)
    if settings.channels[key].recovery and incoming.kind != "xiaomi":
        raise ValueError("自动换址仅适用于米家来源")
    sources = [incoming]
    for other in settings.channels.keys() - {key}:
        try:
            source = parse_source(read_private(binding(settings, other)))
        except (OSError, ValueError, TypeError, RecursionError):
            # 监督器不会加载无法解析或没有授权的来源。单路损坏不应阻断其它通道。
            continue
        if source.identity == incoming.identity:
            raise ValueError("同一路设备不能重复绑定")
        if incoming.kind == source.kind == "xiaomi" and (
            check_address or settings.channels[key].recovery or settings.channels[other].recovery
        ):
            # 同一网关可以有不同子设备和镜头，但不能把另一台机器当成本路候选。
            a, b = urlsplit(incoming.url), urlsplit(source.url)
            if a.hostname == b.hostname and device_key(incoming) != device_key(source):
                raise ValueError("不同设备地址冲突")
        sources.append(source)
    xiaomi_accounts(sources)


def _publish(target: Path, data: dict[str, object], replace: bool) -> None:
    """在同一私有目录内完成刷盘及原子替换，不留下部分写入或半份授权。"""
    fd, tmp = tempfile.mkstemp(dir=target.parent)
    try:
        with os.fdopen(fd, "w") as file:
            json.dump(data, file, ensure_ascii=False)
            file.flush()
            os.fsync(file.fileno())
        if replace:
            os.replace(tmp, target)
        else:
            os.link(tmp, target)
    finally:
        Path(tmp).unlink(missing_ok=True)


def bind(settings: Settings, key: str, src: Path, replace: bool) -> None:
    """导入已核验的私有候选，显式更新与自动换址互斥。"""
    target = binding(settings, key)
    data = read_private(src)
    with _binding_lock(settings):
        validate_binding(settings, key, data)
        _publish(target, data, replace)


def revoke(settings: Settings, key: str) -> None:
    """撤销优先于在途的地址刷新，后到的旧任务不能再次创建绑定。"""
    with _binding_lock(settings):
        binding(settings, key).unlink(missing_ok=True)


def commit_address(settings: Settings, key: str, expected: Access, data: dict[str, object]) -> Access:
    """仅在首帧通过后提交主机地址。再次比对原绑定版本、账号、镜头、授权及全部取流参数。"""
    target = binding(settings, key)
    with _binding_lock(settings):
        if expected.state != "bound" or inspect_bindings(settings)[key] != expected:
            raise ValueError("授权已经变更")
        validate_binding(settings, key, data)
        source = parse_source(expected.data)
        old, new = urlsplit(source.url), urlsplit(parse_source(data).url)
        if (source.kind != "xiaomi" or source.token != data.get("token")
                or old._replace(netloc=old.netloc.rsplit("@", 1)[0] + "@" + (new.hostname or "")) != new):
            raise ValueError("仅允许变更已绑定米家设备的地址")
        if old.hostname == new.hostname:
            return expected
        _publish(target, data, True)
        return Access("bound", str(target.lstat().st_ctime_ns), data)


def check_gateway(path: Path) -> None:
    """只启动已校验的 go2rtc v1.10.0 Linux amd64 发行文件。"""
    with path.open("rb") as file:
        if hashlib.file_digest(file, "sha256").hexdigest() != GATEWAY_HASH or not os.access(path, os.X_OK):
            raise ValueError("网关版本未通过校验")
