# 商户内容工作台

从广场进入「内容工作台」可选择门店，查看有权使用的碰卡原片，也可导入照片、视频。进入新对话时默认不选原片，可以直接聊选题、拍法与文案。从经营端出片记录进入时只带入指定成片。顾客入口、模拟顾客和无范围的历史点位链接继续使用原匿名归属，不能按门店或时间将游客作品并入商户。持有原文件的商户可以自行导入。

## 创作和改稿

素材区点开原片只预览，点击加号将其带入本轮。助手可以看到该作品此前已提交的素材和本轮选中的文件，点选顺序用于解释“第一条”“这条”。可选用已获碰卡出片授权的本店照片及 Logo，使用本店成片时助手也能参考相应的创作意图和分镜。撤销授权后需要新建作品，旧成片保留。限定只用本轮素材时不带入历史快照、对话、配乐和门店简介。选择「只点评」可以要求助手查看正在预览的版本，点击回复里的时间回看画面，这一轮不会改稿、报价或渲染。模型运行时会将创作指令和所需画面等内容发送到部署方配置的模型服务。任务提交后可以关掉页面，从本店「创作记录」继续。一次只处理同一作品的一项请求。

左侧「版本」切换预览。「从这版继续」改变下一轮修改的基础，「采用这版」标记作品的默认稿并把可编辑版本设为基础。可直接点击镜头和独立字幕，让助手按引用修改。在当前基础版点评后点「按建议改一版」，可在发送前修改上次选中的片段或附件。局部改稿支持按成片时间删段、改独立字幕文字和等时替换镜头。对已经压入视频画面的文字没有原始图层。导出下载预览稿对应的 MP4，无需先采用。失败、停止、追问或文件完全相同均不会替换历史稿。素材顺序、风格和修改效果仍需用户预览确认。

旧素材库不能删除仍在使用的原片。可从「创作记录」删除不再需要的作品，确认后将清除该作品的历史版本、生成素材和对话，保留碰卡原片和上传文件。正在创作或等待费用确认时需先停止或处理报价。删除作品不会返还生成额度。

「项目库」保留原有工程、母版及 OpenChatCut 手动编辑。新稿以独立的 FireRed 快照恢复，两个引擎不同时编辑同一工程。原片与导出文件可以分别下载。

## 效果和生成素材

可以说“整体更有高级感”，或选中一个镜头说“这里改为慢慢推近”。助手可选用首尾淡化、叠化、左右擦除、推近拉远、字幕淡入淡出或上浮。片间转场从上一镜头末帧过渡，保持切点和时长。想撤回时可要求移除效果，或在「版本」中从之前的稿件继续。

首次制作视频时请至少带入一份照片或视频。需要插图、装饰贴纸、过渡视频或 AI 配音时，助手一次可申请生成一份素材。创作助手的确认区显示具体内容和本次额外费用。生成并加入成片后，可在该版素材区单独预览、试听或引用修改。复用上一版的生成素材无需重新付费生成。生成内容可能不准确，请勿将其用作门店实景或商品效果的证明。供应商、费用、输入范围和异常处置见[附加生成说明](c1-generation.md)。

## 逐句剪辑、声音和发布

在当前版本的「按句剪辑」中校对独立字幕。没有独立字幕时可以在本机识别中文口播。识别按成片时间定位，有可能听错或断句不准。可以点击句子回看、修改错字、标出要删的句子、检查删段时长或逐句恢复。确认后新建预览稿，改字保持原声，删句同步剪掉画面和声音。已烘焙在原片里的文字仍会显示。

在「声音」中可减轻底噪、统一响度，或上传本人有权在当前作品中使用的 MP3、M4A、WAV 文件。每个作品最多 12 首，每首 1 秒至 10 分钟且不超过 25 MiB。先试听原件，再选择一首设置音量。说话时压低配乐根据前景声信号调整，也可能受环境声影响。设为零会移除本次添加的背景轨。已混进原片的音乐无法单独移除。重新打开版本沿用当时的混音设置，删除作品也会清理它的配乐。对话续剪可由助手在本作品的授权曲目中选择配乐。

「准备发布」绑定正在预览的版本。可以取帧、叠加标题，编辑、复制小红书和朋友圈文案，下载封面、MP4 和可用的独立字幕或转写 SRT。封面保存取帧时间和排字选项，下载时浏览器按版本画面绘制。助手可以适度夸张、使用比喻，具体工艺、价格、优惠及效果承诺应有依据。建议和商户草稿分开，采用建议后仍可修改再保存。其他页面同时修改会提示冲突。改文案、封面不会新建视频，也不会代为发帖。

## 运行方式

Web 通过 A2 的私有 SQLite 库收发任务。独立进程持有排他锁，每次将一个任务交给 Bubblewrap 内的 Python 进程。它只能访问本轮原片、同一作品的必要快照、只读运行资源及独立的工作目录。模型使用内部 Unix 套接字上的工具服务。工作进程在提交结果前复查门店权限。停止、超时或重启不自动重发有费用的模型请求。备份时一并保存 A2 数据库、media 原片目录和 c1 版本目录，恢复时保持文件与库一致。

上游使用 [FireRed-OpenStoryline 固定版本](https://github.com/FireRedTeam/FireRed-OpenStoryline/tree/c9e945215586f45c12a61c1951ee9a8e9c43a027)。安装脚本保留源码和 LICENSE，补丁接入进程内配置与独立套接字客户端。应用在原生工具上补充授权素材映射、原片区间、快照与局部时间线编辑。默认模型是 qwen-plus 和 qwen3-vl-plus。助手通过一个通用计算入口自行抽帧、比较素材和查看临时图片。计算在第二层 Bubblewrap 中运行，只有本轮授权输入和临时目录，不能联网、获取模型凭据或写入实际作品。上传的授权配乐可在此环境内分析，返回的文字和派生图片可供配置的模型理解。语音识别、按句修改和声音面板操作由断网的本机进程完成。未接入在线素材搜索、公共曲库与自动发布。

## 独立部署

以下命令适用于 Debian 13 x86_64、部署账号 deploy、标准持久卷路径和 Node 24。Web 镜像沿用仓库发布工作流。工作进程还需要 uv、Python 3.11、FFmpeg、ffprobe、Noto CJK、支持 --disable-userns 的 Bubblewrap、util-linux、python3-pil、python3-numpy、patch 和同一提交的 npm 依赖。首次使用前应已初始化门店和 A2 私有存储。非标准路径请同步调整服务单元的工作目录及环境变量。

```sh
umask 077
export C1_STORYLINE_HOME="$HOME/.local/share/c1-storyline"
bash scripts/c1-storyline/install.sh
# 首次启用本地口播识别时另装 FunASR 的 CPU 依赖和校验过的官方量化模型
bash scripts/c1-storyline/install-speech.sh
"$C1_STORYLINE_HOME/.venv/bin/python" scripts/c1-storyline/test_computation.py
"$C1_STORYLINE_HOME/.venv/bin/python" scripts/c1-storyline/test_speech.py
"$C1_STORYLINE_HOME/.venv/bin/python" scripts/c1-storyline/test_sound.py
"$C1_STORYLINE_HOME/.venv/bin/python" scripts/c1-storyline/test_studio.py
"$C1_STORYLINE_HOME/.venv/bin/python" scripts/c1-storyline/test_generation.py
root=/var/lib/nfc-agent-plaza/c1-engine
revision=$(git rev-parse HEAD)
bash scripts/c1-worker/prepare.sh "$root/$revision"
```

在该服务的私有文件 `/var/lib/nfc-agent-plaza/c1-engine/worker.env` 设置 `C1_MODEL_API_KEY`，文件权限 0600。按需覆盖 `C1_MODEL_BASE_URL`、`C1_MODEL` 和 `C1_VISION_MODEL`。附加生成额度 `C1_GENERATION_BUDGET_FEN` 表示每个内容账号在滚动 24 小时内可免逐笔确认的人民币分数。默认值为零，每次均需确认。普通对话、素材理解和剪辑模型调用另计。不要把 Web 的完整凭据文件加载给创作进程。首次发布前检查单元名和目录没有同名服务。升级前等待已有任务结束，并记录原 current 指针。

```sh
ln -s "$revision" "$root/next-$revision"
mv -Tf "$root/next-$revision" "$root/current"
sudo install -m 0644 scripts/c1-worker/plaza-c1.service /etc/systemd/system/plaza-c1.service
sudo systemctl daemon-reload
sudo systemctl enable plaza-c1.service
sudo systemctl restart plaza-c1.service
sudo systemctl status plaza-c1.service
```

启动时在与正式任务相同的沙箱检查可执行程序和工具依赖，无需请求外部模型。启动完成后查看服务日志及创作桌的可用状态。工作进程离线时，Web 仍能浏览和下载已有作品。回滚时停止该进程，将 current 切回上一目录并重启，保留成片和数据库。旧编辑器的依赖见 [OpenChatCut 安装说明](../third-party/openchatcut/README.md)。可选抠图资源缺失时，旧编辑器的实景换背景操作会提示无法使用。
