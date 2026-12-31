#!/usr/bin/env bash
# 在开发机执行。默认只核对 Q1 旧版，明确选择 --backup 才会停旧容器并把备份写到本机。
set -euo pipefail
umask 077
mode=${1:---check}
case "$mode" in
  --check) test "$#" -le 1 ;;
  --backup) test "$#" -eq 2 || { echo '请指定尚不存在的本机私有目录' >&2; exit 2; } ;;
  *) echo '用法：bash backup-old.sh [--check | --backup 本机新目录]' >&2; exit 2 ;;
esac

# 明确使用已登记的 SSH 主机和设备密钥。
function edge_ssh() {
  ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 \
    -o ServerAliveInterval=15 -o IdentitiesOnly=yes -i "$HOME/.ssh/mytos-pro-q1_user_ed25519" user@192.168.10.84 "$@"
}

# 核对项目归属、容器名、镜像与数据挂载。不把包含环境变量的完整 inspect 输出带出盒子。
function old_inventory() {
  edge_ssh 'sudo -n python3 -' <<'PY'
import json, pathlib, subprocess
def docker(*cmd):
    """只运行本机 Docker CLI，标准输出仅用于构造清单。"""
    return subprocess.check_output(["docker", *cmd], text=True)
groups = {
    "nfc-agent-plaza": "edge-https web monitor-onvif monitor-lan-rtsp monitor-vision monitor-encoder monitor-capture monitor-gateway monitor-relay monitor-device-manager lianjing lianjing-db lianjing-dns".split(),
    "plaza-b1-classic": ["bridge", "host", "graph"],
}
required = ["/opt/nfc-agent-plaza", "/etc/nfc-agent-plaza", "/var/lib/nfc-agent-plaza"]
for path in required:
    if not pathlib.Path(path).is_dir() or pathlib.Path(path).resolve() != pathlib.Path(path):
        raise SystemExit("旧版目录不符，停止")
for f in 'opt/nfc-agent-plaza/deploy/compose.yaml opt/nfc-agent-plaza/b1-classic/compose.yaml etc/nfc-agent-plaza/config/plaza.yaml var/lib/nfc-agent-plaza/shop-data/shops.sqlite var/lib/nfc-agent-plaza/a2-data/library.sqlite var/lib/nfc-agent-plaza/lianjing/postgres/pgdata/PG_VERSION var/lib/nfc-agent-plaza/b1-classic/neo4j/databases/'.split():
    if not (pathlib.Path("/") / f).exists():
        raise SystemExit("旧版关键文件缺失，停止")
records = {}
for project, allowed in groups.items():
    ids = docker("ps", "-aq", "--filter", "label=com.docker.compose.project=" + project).split()
    if not ids:
        raise SystemExit("缺少旧项目 " + project)
    for c in json.loads(docker("inspect", *ids)):
        label = c["Config"]["Labels"]
        service = label["com.docker.compose.service"]
        name = c["Name"].lstrip("/")
        image = c["Config"]["Image"]
        if service not in allowed or name != f"{project}-{service}-1" or not image.startswith("edge/"):
            raise SystemExit("项目已有变化，停止")
        if c["State"]["Status"] != "running" or c["HostConfig"]["RestartPolicy"]["Name"] != "unless-stopped":
            raise SystemExit("容器状态或重启策略变化，停止")
        for m in c["Mounts"]:
            if m["Type"] == "tmpfs":
                continue
            if m["Type"] != "bind" or not any(pathlib.Path(m["Source"]).resolve().is_relative_to(p) for p in required):
                raise SystemExit("发现未纳入备份的持久卷，停止")
        if docker("image", "inspect", "--format", "{{.Id}}", image).strip() != c["Image"]:
            raise SystemExit("镜像标签已移动，停止")
        records[project,service] = (name,c["Id"],image,c["Image"])
if len(records)!=14 or not records["nfc-agent-plaza","web"][2].startswith("edge/plaza-web:523df00"):
    raise SystemExit("当前版本不再匹配 Q1 旧版")
for project, services in groups.items():
    for service in services:
        if (project, service) in records:
            print(*records[project,service],sep="\t")
PY
}
inventory=$(old_inventory)
if [ "$mode" = --check ]; then
  printf '%s\n' "$inventory" | cut -f1,3
  echo '旧版清单与挂载核对通过，未停服。'
  exit 0
fi
for tool in zstd tar sha256sum;do command -v "$tool" >/dev/null;done
out=$2
mkdir -m 0700 -- "$out"
out=$(realpath -- "$out")
printf '%s\n' "$inventory" > "$out/containers.tsv"
mapfile -t images < <(cut -f3 "$out/containers.tsv" | sort -u)
for img in "${images[@]}";do [[ $img =~ ^edge/[a-zA-Z0-9_.:-]+$ ]];done
mapfile -t ids < <(cut -f2 "$out/containers.tsv")
for cid in "${ids[@]}";do [[ $cid =~ ^[a-f0-9]{64}$ ]];done
# 先导出不可变镜像，停服期间仅传输状态文件。压缩和校验均在开发机完成。
edge_ssh sudo -n docker image save "${images[@]}" | zstd -T2 -3 -q > "$out/images.tar.zst"
zstd -qdc "$out/images.tar.zst" | tar -tf - > "$out/images.index"
grep -qx 'manifest.json' "$out/images.index"
test "$(old_inventory)" = "$inventory" || { echo '备份期间版本变化，停止' >&2; exit 1; }
# 出错时仅恢复本次清单内的旧容器。成功后保留所有原始容器、镜像和目录并维持停机。
function resume_old() {
  trap - ERR INT TERM
  for ((n=${#ids[@]}-1;n>=0;n--));do
    edge_ssh sudo -n docker start "${ids[n]}" >/dev/null || echo "旧容器需现场检查 ${ids[n]}" >&2
  done
  exit 1
}
trap resume_old ERR INT TERM
for cid in "${ids[@]}";do edge_ssh sudo -n docker stop -t 90 "$cid" >/dev/null;done
edge_ssh "sudo -n docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' ${ids[*]}" > "$out/stopped"
awk '$1!="exited" || $2==137 {bad=1} END {exit (bad || NR!=14)}' "$out/stopped"
edge_ssh 'sudo -n tar --numeric-owner --acls --xattrs -C / -cf - opt/nfc-agent-plaza etc/nfc-agent-plaza var/lib/nfc-agent-plaza' \
  | zstd -T2 -3 -q > "$out/state.tar.zst"
zstd -qdc "$out/state.tar.zst" | tar -tf - > "$out/state.index"
for f in opt/nfc-agent-plaza/deploy/compose.yaml opt/nfc-agent-plaza/b1-classic/compose.yaml etc/nfc-agent-plaza/config/plaza.yaml var/lib/nfc-agent-plaza/shop-data/shops.sqlite var/lib/nfc-agent-plaza/a2-data/library.sqlite var/lib/nfc-agent-plaza/lianjing/postgres/pgdata/PG_VERSION var/lib/nfc-agent-plaza/b1-classic/neo4j/databases/;do
  grep -Fxq "$f" "$out/state.index"
done
(cd "$out" && sha256sum images.tar.zst state.tar.zst containers.tsv > SHA256SUMS && sha256sum -c SHA256SUMS)
trap - ERR INT TERM
echo '备份校验通过，旧版已停止，原容器和数据均已保留。'
