"""长期机位的本机运行策略。浏览器只能操作预登记机位，接入码不携带地址、口令或视频。"""

import hashlib
import json
import logging
import secrets
import time
from dataclasses import dataclass
from pathlib import Path

from .config import (
    Settings,
    _binding_lock,
    _publish,
    binding,
    inspect_bindings,
    load_settings,
    read_private,
    slug,
    validate_binding,
)
from .sources import device_key, parse_source


@dataclass(frozen=True)
class State:
    """采集开关、分析偏好与显式重连代次。暂停设备不丢失分析偏好。"""

    enabled: bool = True
    analyze: bool = True
    restart: str = ""

    @property
    def analysis(self) -> bool:
        """分析仅能在采集和分析都启用时运行。"""
        return self.enabled and self.analyze


def _path(home: Path, key: str) -> Path:
    """每路策略独立保存，不改变授权清单与机位标定版本。"""
    return home / f"{slug(key)}.operation.json"


def read_state(home: Path, key: str) -> State:
    """没有覆盖策略时沿用原设置，损坏或不可访问时停止采集。"""
    try:
        data = read_private(_path(home, key))
        if (type(data.get("enabled")) is bool and type(data.get("analyze")) is bool
                and isinstance(data.get("restart"), str)):
            return State(bool(data["enabled"]), bool(data["analyze"]), str(data["restart"]))
    except FileNotFoundError:
        return State()
    except (OSError, ValueError, TypeError, RecursionError):
        pass
    return State(False, False)


def _revision(home: Path, key: str) -> str:
    """使用私有文件身份生成操作前置条件，拒绝滞后页面的移除和重复命令。"""
    digest = hashlib.sha256()
    for path in (home / f"{slug(key)}.source.json", _path(home, key)):
        try:
            info = path.lstat()
            digest.update(f"{info.st_ino}:{info.st_ctime_ns}/".encode())
        except FileNotFoundError:
            digest.update(b"-")
    return digest.hexdigest()[:24]


def public_state(home: Path, key: str, row: dict[str, object]) -> dict[str, object]:
    """投影非敏感设备状态。时间取自最后一张合格帧，不把故障记录为移除。"""
    policy = read_state(home, key)
    state = row.get("state") if policy.enabled else "disabled"
    if state == "checking_address":
        state = "connecting"
    if state not in ("online", "retrying", "connecting", "unbound", "disabled", "auth_required"):
        state = "offline"
    return {"device": {"state": state, "lastSeen": row.get("last_seen_ms"),
                       "analysis": policy.analysis, "revision": _revision(home, key)}}


def _hash(value: object) -> str:
    """仅为本地核验生成摘要，不将来源数据复制到接入凭据。"""
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def prepare(settings: Settings, key: str, source: Path) -> str:
    """现场核验候选文件后生成五分钟单次码，文件内容或现有绑定变化均使码失效。"""
    target = binding(settings, key)
    with _binding_lock(settings):
        data = read_private(source)
        validate_binding(settings, key, data, check_address=True)
        if source.resolve() == target.resolve():
            raise ValueError("请提供独立的接入候选文件")
        code = secrets.token_urlsafe(18)
        _publish(settings.home / f"{key}.pending.json", {
            "path": str(source.resolve()), "fingerprint": _hash(data), "proof": _hash(code),
            "revision": _revision(settings.home, key), "expires": time.time() + 300,
        }, True)
        return code


def operate(home: Path, key: str, source_id: str, action: str, revision: str, code: str = "") -> None:
    """在来源文件锁内核验机位与操作代次，停用、移除和显式重连均由采集监督器接管。"""
    settings = load_settings(home)
    target = binding(settings, key)
    if settings.channels[key].source_id != source_id:
        raise PermissionError
    with _binding_lock(settings):
        if revision != _revision(home, key):
            raise ValueError("设备状态已变化")
        policy = read_state(home, key)
        pending = home / f"{key}.pending.json"
        if action == "activate":
            grant = read_private(pending)
            expires = grant.get("expires")
            if (not isinstance(expires, (int, float)) or time.time() >= expires or revision != grant.get("revision")
                    or not secrets.compare_digest(_hash(code), str(grant.get("proof")))):
                raise ValueError("接入码无效")
            data = read_private(Path(str(grant["path"])))
            if _hash(data) != grant.get("fingerprint"):
                raise ValueError("来源已变化")
            validate_binding(settings, key, data, check_address=True)
            pending.unlink()
            _publish(target, data, True)
        elif action == "remove":
            target.unlink()
            pending.unlink(missing_ok=True)
            _path(home, key).unlink(missing_ok=True)
        elif target.is_file() and action in ("disable", "enable", "reconnect", "pause", "analyze"):
            if not policy.enabled and action not in ("enable", "disable"):
                raise ValueError("请先启用设备")
            _publish(_path(home, key), {
                "enabled": action != "disable",
                "analyze": action == "analyze" or (policy.analyze and action != "pause"),
                "restart": secrets.token_hex(8) if action in ("enable", "reconnect") else policy.restart,
            }, True)
        else:
            raise ValueError("操作无效")
        logging.getLogger(__name__).info("已执行设备操作 %s %s", key, action)


def active_inputs(home: Path) -> dict[str, tuple[str, str]]:
    """核实 P0 的有效机位，给客流域返回来源标识及授权绑定摘要。

    :param home: 登记机位、来源绑定和独立分析开关所在的私有目录。
    :returns: 有权限、无冲突且采集与分析均开启的机位，不含连接地址和凭据。
    """
    return _inputs(home, analysis=True)


def preview_inputs(home: Path) -> dict[str, tuple[str, str]]:
    """用于标定的已绑定机位。分析开关关闭时仍允许核准取景，不影响互联准入。

    :param home: P0 私有配置目录。
    :returns: 已启用机位的来源及绑定摘要。
    """
    return _inputs(home, analysis=False)


def _inputs(home: Path, *, analysis: bool) -> dict[str, tuple[str, str]]:
    """分析和取景都核验实际设备绑定，分析另须启用分析开关。"""
    settings = load_settings(home)
    result: dict[str, tuple[str, str]] = {}
    for key, access in inspect_bindings(settings).items():
        if access.state != "bound":
            continue
        state = read_state(home, key)
        if not state.enabled or (analysis and not state.analysis):
            continue
        source = parse_source(access.data)
        if source.kind == "xiaomi":
            # 绑定账号、主设备和镜头，允许 P0 自动刷新同一设备的局域网地址。
            generation = device_key(source)
        else:
            # 普通 RTSP/ONVIF 端点可被其他设备复用，重新登记后必须重新授权。
            identity = binding(settings, key).lstat()
            if str(identity.st_ctime_ns) != access.revision:
                continue
            generation = f"{identity.st_ino}:{access.revision}"
        result[key] = (settings.channels[key].source_id, _hash((source.identity, generation)))
    return result
