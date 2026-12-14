# B1 门店地图调查

本目录的算法来自 [ShaoRoy/site-selection-skill v2.10.79](https://github.com/ShaoRoy/site-selection-skill/tree/v2.10.79)，固定提交 `d9414136b3034fe517ecf7c7213dee4b0c5a94d0`。原版 Apache-2.0 许可和 NOTICE 随目录保留。地图服务和数据分别按各自许可使用。

* `poi_candidates.py` 原样保留 `scripts/site_core.py` 的 `dedupe`、`_dice`、`_num` 和 `haversine_m`。B1 的批量入口通过标准输入接收经纬度和名称，逐对交由上游函数识别可能的重复点位。随后由 TypeScript 核实供应方原始 ID、门店地址与楼层。两条不同 ID 的同源记录可能对应同一商场内的两家门店，故保留待核。运行环境需提供 Python 3 标准库。
* `geo.ts` 摘取上游原生 `dsh/site-tools.ts` 的球面距离与 WGS84→GCJ-02 坐标换算函数，导出给 B1。调查回执使用 GCJ-02；门店资料保留确认时的原始坐标系，渲染 OSM 地图时转换为 WGS84。
* 国内数据源读取 `B1_AMAP_WEB_KEY` 或 `B1_TENCENT_MAP_KEY`。两者均可用时，周边查询分别取得地点清单；步行路线优先使用腾讯步行服务。如果只返回一页，或存在来源失败，结果会说明样本限制。地图点位和路网预计时间与门店实测客流、营业额各自呈现。
* 未配置国内服务时，低频 Demo 可通过 [Photon](https://github.com/komoot/photon) 查询 OpenStreetMap 地点，按半径核对。关键词为具体品牌时按名称检索，常见业态可按 OSM 标签查询。Photon 为社区公共数据，中文门牌与室内数据覆盖会因城市而异。
* `B1_PHOTON_URL` 可指定自建地理编码服务。步行路线可配置 `B1_OSRM_FOOT_URL`，该地址应指向基于 **foot** 数据构建的 OSRM 服务根路径。仅在非商业低频演示环境设置 `B1_OSM_DEMO_ROUTING=1` 启用 FOSSGIS 公共步行路由。公开路由限制见 [OSRM 使用约定](https://github.com/Project-OSRM/osrm-backend/wiki/Demo-server)。后端按主机节流并短暂缓存重复查询。设 `B1_OSM_FALLBACK=0` 可完全关闭公共来源。
* 测试用例位于 `src/server/b1/map-investigation.test.ts`。设 `B1_MAP_LIVE_TEST=1 B1_OSM_DEMO_ROUTING=1` 后运行该测试，可验证上海公开地标的真实周边与步行路线。

* `walking-matrix.ts` 适配同一上游版本的步行矩阵分批与限流退避方法，供多起点到店的路线比较使用。
