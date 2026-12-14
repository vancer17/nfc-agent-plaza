# B1 原生 Host 经营诊断规则

`v2.0.0.patch` 相对 [QwenPaw-Data v2.0.0](https://github.com/agentscope-ai/QwenPaw-Data/releases/tag/v2.0.0)（`3d0675c`）记录 B1 专用的对话说明与提问工具描述差异。原生计划、查询、暂停/恢复、权限以及报告生成技能均由上游实施。模板与入口工具的描述需要同时更新，避免对如何提问的指令相互冲突。

补丁针对上游 `qwenpaw-data-host-core` 的 `prompts/AGENT.md` 和 `agent/tools/ask_user_question.py`，调整 B1 的业务提问、补充资料和计划执行提示。保留上游同版本的 [Apache-2.0 许可](LICENSE)与[署名说明](NOTICE)。

先激活承载 B1 的专用 Python 虚拟环境，在 AI 超市仓库根目录执行以下命令。需提供系统 `patch` 命令。

```sh
python scripts/b1-host-policy/apply.py
```

重启对应的 Host 实例。若使用默认本机地址，可运行 `curl -fsS http://127.0.0.1:8766/health` 检查服务。重新安装同版本 Host 后可以再次应用补丁。恢复上游规则时，执行 `python scripts/b1-host-policy/apply.py --restore` 并重启 Host。升级上游版本前，需对照新版本的规则及工具重新验证补丁。
