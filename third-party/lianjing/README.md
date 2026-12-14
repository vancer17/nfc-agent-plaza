# A2 内部视频生成服务

本集成固定连镜（https://github.com/zaylora/video-canvas）提交 `bf1230240c97c998e02d52874f462e3a82e42842`。主项目采用 MIT 许可证，原许可证见本目录 LICENSE。上游创作方法的其他署名保留在其 `backend/internal/marketing/methods/NOTICE.md`。本目录补丁支持到店纯文字创作、多图参考和分阶段错误提示，普通营销项目继续要求商品图。累计补丁基于上述固定提交生成，SHA-256 为 `27b8f5f6d822c82b95feb79ecaddbe1e8d84b19ed78d003122e3cc52c960c36a`。

## Debian 安装

安装 git、curl、Python 3、FFmpeg、PostgreSQL、OpenSSL、Go 1.27。Debian 13 可从 trixie-backports 安装 golang-1.27-go。确保 PostgreSQL 服务就绪。以实际运行 A2 的普通用户从 AI 超市仓库根目录执行以下命令。安装器只在数据库初始化及 systemd 服务安装时使用 sudo。

```bash
plaza_dir="$PWD"
integration_dir="$HOME/nfc-agent-plaza-integrations/video-canvas"
mkdir -p "$(dirname "$integration_dir")"
git clone https://github.com/zaylora/video-canvas.git "$integration_dir"
cd "$integration_dir"
git checkout -b feat/nfc-visit-diary bf1230240c97c998e02d52874f462e3a82e42842
git apply "$plaza_dir/third-party/lianjing/visit-diary.patch"
bash scripts/nfc-a2/install-service.sh
curl -fsS http://127.0.0.1:38180/health
python3 scripts/nfc-a2/register-accounts.py
```

## 发布检查与 DNS 排障

在主项目根目录，以运行 A2 的普通账号执行 `python3 scripts/a2-generation/check-service.py`。脚本检查百炼 API 域名解析与 TLS、连镜健康状态、普通账号登录、无图与幂等建单能力，以及无图和单图分镜估价。不会发起模型生成。可用 `--env` 指定连镜普通账号文件。传入域名列表会替换默认值，如需检查下载服务，请同时传入当前渠道和实际下载主机名，勿传入带签名的 URL。

连镜会检查同一主机名解析出的全部地址。若日志出现 `blocked_address`，请检查 A、AAAA 两类记录和实际下载主机名。保留服务端内网地址校验与 TLS 验证，避免使用代理合成的非公网地址、写死上游 IP 或记录签名链接。处于转存重试中的任务可以等待原任务恢复。

发布时可用测试门店分别通过「AI 自由发挥」、只选拍摄方向、只填想法和单张示例照片执行「先看分镜」，确认四项均有分镜。任选一条无图分镜确认出片，验证视频可下载、播放并出现在「我的成片」。这些操作会消耗连镜积分和供应商额度。历史失败任务不自动重提。

顾客端按连接、配置、额度、繁忙、参考素材分析、分镜规划和视频生成分别提示。排障时按连镜日志里的环节与 `error_type` 追查，避免向顾客展示供应商原始响应。

## 从有图版本升级

先升级连镜服务，再发布主应用。已有本次修改的连镜源码目录可直接构建。其他环境在干净的固定基线上应用上文的累计补丁，勿在旧版补丁上重复叠加。

1. 等待正在执行的任务完成，备份 PostgreSQL、素材与服务配置。使用原服务账号和原配置目录运行 `bash scripts/nfc-a2/install-service.sh`，保留数据库、密钥与已有账号。
2. 启动时自动执行 `0094`、`0095` 两个迁移，为建单请求增加可空 UUID、请求摘要和按账号隔离的唯一索引。旧项目不需要补填编号。
3. 检查 `/health`，用原普通账号登录后请求 `GET /api/v1/marketing/options`，确认 `visit_text` 和 `project_idempotency` 均为 `true`。旧服务只允许有图出片，主应用会提示无图任务需要升级。
4. 原有万相 3.0 的 `omni` 配置兼容无图输入。新安装通过主项目 `scripts/a2-generation/configure-bailian.py` 同时声明 `t2v` 和 `omni`。已有账号无需重新注册或充值。

## 运行与模型

服务仅在 `127.0.0.1:38180` 监听；后台队列使用 PostgreSQL。主进程以普通用户身份运行并启动上游插件子进程。安装器生成的数据库密码、加密主密钥、JWT 签名密钥及账号密码分开保存在该用户的 `~/.config/nfc-agent-plaza/`，文件权限仅允许本人读取。数据库名为 `nfc_lianjing`，素材目录为 `~/.local/share/nfc-lianjing/assets`。运行状态可用 `systemctl status nfc-lianjing` 查看，升级补丁时先核对并等待活跃任务完成。

使用 `lianjing-admin.env` 的管理账号配置两个模型，普通应用只读取 `lianjing.env`。视觉模型内部名称为 `a2-vision`，使用支持图像的百炼聊天模型；视频模型为 `wan3.0-video`，使用上游的 `alibaba-video` 插件，支持文生视频与多图参考，素材传输设置为 `dataUrl`。这允许模型读取用户图片并保持存储接口仅在本机可见。API 密钥保存在连镜内置加密凭证仓库。普通服务账号首次获得 500 连镜内部积分，外部模型费用由配置密钥所属的供应商账户承担。

## A2 创作接口

采用上游已有的登录、图片上传、`POST /api/v1/marketing-projects`、读取项目、逐脚本出片接口。创建项目时，在原有 settings 中传 `creative_mode: "visit_diary"` 和 `reference_roles`，逐项与 `product_asset_ids` 对应。可选用途为 `subject`、`environment`、`storefront`。

**无图创作**时，`product_asset_ids` 和 `reference_roles` 均传空数组。`settings.description` 必须非空，由主应用从拍摄方向、拍摄想法或 AI 自主创作要求，以及公开店名、行业、项目名称与门店简介中构造。只执行文字编剧，跳过图片识别与该环节费用。万相的 `input` 只传 `prompt`，不传 `media`。片尾 Logo 与店名由主应用在本地合成。

**有图创作**时，上传一到四张照片，以店名和顾客创意作为 `settings.description`。队列对每张参考图发起一次独立视觉分析。每次仅传当前图片和用途，返回可见对象、静态特征和人物状态。服务端按上传顺序绑定图号，将人物区分为未见人物、背景路人或拍摄主体，按每张照片独立预估和结算视觉调用。任何图片分析失败都不会发布部分事实卡。导演随后结合有图号的事实卡与顾客创意安排动作、运镜和转场，保留背景路人的背景身份。最终由连镜原有百炼适配器提交参考原图和提示词。该模式的图像分析不要求促销卖点和下单文案，旁白可以留空。

**恢复任务**时，主应用为新项目传入本地任务 UUID 作为 `idempotency_key`，在首次提交前保存请求快照。相同账号、相同键、相同参数重复提交返回原项目，不重复写分镜或冻结积分。相同键对应不同请求返回 HTTP 409。只有旧版的有图任务会按独占的上传 ID 对账。视频渲染继续使用同一任务编号作为幂等键。

用上游 `scripts/check.sh backend` 运行格式检查、构建与常规测试。独立测试库配置 `TEST_DATABASE_DSN` 后，可运行 `go test ./internal/tests/service -run TestMarketing_ -count=1` 验证包含任务生命周期的集成测试。到店用例覆盖无图建单与生成、并发重试和账号隔离、逐图附件数量、原图次序、顾客创意与视觉事实隔离、人物来源、部分失败和实际积分结算。
