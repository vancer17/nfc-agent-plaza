"""向 B1 专用 QwenPaw-Data 注册工作台的会话级地图、资料和经营数据工具。"""
import argparse
import json
import os
from urllib.request import ProxyHandler, Request, build_opener


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8781/api/b1/map-tools",
                        help="Host 及其 Docker 工作区均能访问的工作台 MCP 地址")
    parser.add_argument("--store-url", default="http://127.0.0.1:8781/api/b1/store-tools",
                        help="Host 及其 Docker 工作区均能访问的经营数据 MCP 地址")
    args = parser.parse_args()
    endpoint = os.environ.get("B1_HOST_URL", "http://127.0.0.1:8766").rstrip("/") + "/api/mcp"
    token = os.environ["QWENPAW_DATA_API_TOKEN"]
    client = build_opener(ProxyHandler({}))
    def call(url, method="GET", data=None):
        req = Request(url, data=json.dumps(data).encode() if data is not None else None,
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                      method=method)
        with client.open(req, timeout=20) as response:
            return json.load(response)
    servers = [
        ("b1_maps", "当前门店会话的周边地图调查、工作区资料搜索与取用", args.url,
         {"investigate_store_area", "get_place_details", "compare_walking_origins", "search_workspace", "open_workspace_file"}),
        ("b1_store", "当前门店会话的经营数据查询：门店概况、区域客流、周期对比、入口进出和经营记录", args.store_url,
         {"get_store_overview", "get_traffic_summary", "compare_traffic_periods", "get_entrance_flow", "get_business_records"}),
    ]
    existing = {item["name"]: item for item in call(endpoint)["mcps"]}
    for name, description, url, expected in servers:
        desired = {"name": name, "description": description, "enabled": True, "is_stateful": False,
                   "execution_timeout": 75, "mcp_config": {"type": "http_mcp", "url": url, "timeout": 65}}
        current = existing.get(name)
        if current is None:
            call(endpoint, "POST", desired)
        elif any(current.get(key) != desired[key] for key in ("description", "enabled")) or current["mcp_config"]["url"] != url:
            call(endpoint + "/" + name, "PUT", desired)
        names = {tool["name"] for tool in call(endpoint + "/" + name + "/tools")["tools"]}
        if not expected.issubset(names):
            raise SystemExit("Host 未发现完整的 " + name + " 工具定义。")
    print("B1 原生地图、资料和经营数据工具已注册，Host 可读取工具定义。")


if __name__ == "__main__":
    main()
