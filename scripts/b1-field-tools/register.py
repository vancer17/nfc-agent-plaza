"""向 B1 专用 QwenPaw-Data 注册工作台的会话级地图与资料查询工具。"""
import argparse
import json
import os
from urllib.request import ProxyHandler, Request, build_opener


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8781/api/b1/map-tools",
                        help="Host 及其 Docker 工作区均能访问的工作台 MCP 地址")
    args = parser.parse_args()
    endpoint = os.environ.get("B1_HOST_URL", "http://127.0.0.1:8766").rstrip("/") + "/api/mcp"
    token = os.environ["QWENPAW_DATA_API_TOKEN"]
    client = build_opener(ProxyHandler({}))
    name = "b1_maps"
    desired = {"name": name, "description": "当前门店会话的周边地图调查、工作区资料搜索与取用",
               "enabled": True, "is_stateful": False, "execution_timeout": 75,
               "mcp_config": {"type": "http_mcp", "url": args.url, "timeout": 65}}
    def call(url, method="GET", data=None):
        req = Request(url, data=json.dumps(data).encode() if data is not None else None,
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                      method=method)
        with client.open(req, timeout=20) as response:
            return json.load(response)
    existing = next((item for item in call(endpoint)["mcps"] if item["name"] == name), None)
    if existing is None:
        call(endpoint, "POST", desired)
    elif any(existing.get(key) != desired[key] for key in ("description", "enabled")) or existing["mcp_config"]["url"] != args.url:
        call(endpoint + "/" + name, "PUT", desired)
    names = [tool["name"] for tool in call(endpoint + "/" + name + "/tools")["tools"]]
    if not {"investigate_store_area", "get_place_details", "compare_walking_origins", "search_workspace", "open_workspace_file"}.issubset(names):
        raise SystemExit("Host 未发现门店调查或资料工具。")
    print("B1 原生地图与资料工具已注册，Host 可读取工具定义。")


if __name__ == "__main__":
    main()
