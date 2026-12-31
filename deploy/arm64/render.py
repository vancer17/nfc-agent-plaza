#!/usr/bin/env python3
"""由生产编排生成 Q1 运行清单。复用盒子上已验证的连镜、采集和数据库镜像。"""
from pathlib import Path

import yaml

DEPLOY = Path(__file__).resolve().parent.parent
DATA = "/var/lib/plaza-q1"
LEGACY = "934027ef11acb2153a014cab02e1d9dff88b52ac-arm64-1"
PROFILE = "seccomp=/opt/plaza-q1/config/b1-worker-seccomp-arm64.json"


def configure_monitor(services):
    """仅让 OpenRC 启动依赖网卡的服务，避免 Docker 冷启动时恢复上次的监听与共享。"""
    for service in ("monitor-gateway", "monitor-device-manager", "monitor-lan-rtsp", "monitor-onvif"):
        services[service].update(profiles=["lan-monitor"], restart="on-failure:3")
    # 客流服务会等待取流恢复。未取得 IP 时其余业务仍可独立启动。
    services["monitor-vision"]["depends_on"]["monitor-gateway"]["required"] = False
    manager = services["monitor-device-manager"]
    manager["environment"] = dict(manager["environment"])
    for key in ("BIND", "HOME_NETWORK", "HOME_ID", "NETWORK_ID"):
        name = "PLAZA_MONITOR_" + key
        manager["environment"][name] = "${" + name + ":-}"
    for script in ("service", "admission", "manager", "client"):
        path = f"scripts/monitor/devices/{script}.py"
        manager["volumes"].append({"type": "bind", "source": "./" + path, "target": "/app/" + path,
                                   "read_only": True, "bind": {"create_host_path": False}})
    # 授权范围来自原配置，运行时文件只替换监听地址，不向新场地放开匿名读流。
    for name, directory in (("monitor-lan-rtsp", "lan"), ("monitor-onvif", "onvif")):
        for mount in services[name]["volumes"]:
            if mount["target"] == f"/var/lib/plaza/runtime/{directory}":
                mount["source"] = f"{DATA}/lan/monitor/{directory}"


def compose():
    """只启动已恢复的站点，排除初始化任务、开发机回环转发以及旧容器网络。"""
    text = (DEPLOY / "compose.yaml").read_text()
    text = text.replace("172.30.242.", "172.30.243.")
    text = text.replace("${PLAZA_STATE_ROOT:-/var/lib/nfc-agent-plaza}", DATA)
    text = text.replace("${PLAZA_CONFIG_ROOT:-/etc/nfc-agent-plaza}", "/etc/plaza-q1")
    text = text.replace("${PLAZA_SECRETS_ROOT:-/etc/nfc-agent-plaza/secrets}", "/etc/plaza-q1/secrets")
    config = yaml.safe_load(text)
    services = config["services"]
    for name in ("deploy-config", "monitor-config", "monitor-rtsp-loopback", "lianjing-init", "lianjing-check"):
        del services[name]
    for name, service in services.items():
        service.pop("profiles", None)
        for dependency in ("monitor-config", "lianjing-init"):
            service.get("depends_on", {}).pop(dependency, None)
        if name.startswith("monitor-"):
            service["image"] = f"edge/plaza-monitor:{LEGACY}"
        service["pull_policy"] = "never"
        for mount in service.get("volumes", []):
            if isinstance(mount, dict):
                mount["bind"] = {"create_host_path": False}
    # 只绑定当前门店的媒体地址。未传入地址时回到仅本机模式。
    gateway = services["monitor-gateway"]
    gateway["environment"] = dict(gateway["environment"], MONITOR_WEBRTC_BIND="${PLAZA_MONITOR_BIND:-}")
    gateway["volumes"].append({"type": "bind", "source": "./scripts/monitor/gateway.mjs",
                               "target": "/app/scripts/monitor/gateway.mjs", "read_only": True,
                               "bind": {"create_host_path": False}})
    configure_monitor(services)
    services["lianjing"]["image"] = f"edge/plaza-lianjing:{LEGACY}"
    services["lianjing-dns"]["image"] = "edge/dnsproxy:arm64"
    db = services["lianjing-db"]
    db["image"] = "edge/postgres:arm64"
    db["volumes"] += ["./pg-shmem.so:/opt/plaza/pg-shmem.so:ro", "./pg-preload:/etc/ld.so.preload:ro"]
    worker = services["b1-worker"]
    worker["image"] = "${FACTORY_WORKER_IMAGE:?缺少 ARM64 B1 镜像}"
    # 只有受信启动器能接触原始 proc。完成 PID、挂载和用户隔离后才运行 Worker。
    worker["security_opt"] = ["no-new-privileges:true", PROFILE, "systempaths=unconfined"]
    worker["entrypoint"] = ["/usr/bin/python3", "-I", "-B", "/opt/plaza/private-proc.py", "worker"]
    worker["cgroup_parent"] = "/plaza-q1-b1"
    worker.pop("pids_limit")
    for src, dst in (("private-proc.py", "/opt/plaza/private-proc.py"),
                     ("app-server.ts", "/app/src/server/b1/app-server.ts")):
        worker["volumes"].append({"type": "bind", "source": f"./{src}", "target": dst,
                                  "read_only": True, "bind": {"create_host_path": False}})
    web = services["web"]
    web["image"] = "${FACTORY_WEB_IMAGE:?缺少 ARM64 Web 镜像}"
    web["security_opt"] = ["no-new-privileges:true", PROFILE]
    web["command"] = [
        "node", "--env-file=/run/secrets/app-factory.env", "--import", "./scripts/deploy/load-secrets.mts",
        "node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "3189",
    ]
    web["depends_on"] = {"lianjing": {"condition": "service_healthy"}}
    web["environment"].update(
        CUSTOMER_ORIGIN_FILE="/run/plaza-lan/origin",
        FACTORY_SQL_SOCKET="/run/factory-sql/control.sock",
        FACTORY_BROWSER_SOCKET="/run/factory-browser/control.sock",
        FACTORY_SQL_SHOPS="*",
    )
    # 挂载目录而非单个文件，确保原子换址后工作台立刻读到新的分享入口。
    web["volumes"].append({"type": "bind", "source": f"{DATA}/lan/public", "target": "/run/plaza-lan",
                           "read_only": True, "bind": {"create_host_path": False}})
    for path, dest in (("run", "/run/factory"), ("sql-run", "/run/factory-sql"),
                       ("browser-run", "/run/factory-browser"), ("web.env", "/run/secrets/app-factory.env")):
        web["volumes"].append({
            "type": "bind", "source": f"{DATA}/app-factory/{path}", "target": dest,
            "read_only": path != "run", "bind": {"create_host_path": False},
        })
    return {"name": "plaza-q1", "networks": config["networks"], "services": services}


if __name__ == "__main__":
    print(yaml.safe_dump(compose(), sort_keys=False, allow_unicode=True))
