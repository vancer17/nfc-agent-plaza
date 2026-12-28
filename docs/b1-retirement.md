# B1 旧诊断会话退役

[退役命令](../scripts/b1-worker/retire.mts)只处理 `b1_host_sessions` 中逐个指定的旧会话 UUID。请在项目根目录使用 Node.js 24 执行。以下命令用 `$DB` 表示现有门店库的绝对路径，`$SESSION` 表示人工核准的单个旧会话编号。多个编号需重复传入 `--session`。禁止整库覆盖、按表名前缀清空或使用通配符。

## 1. 盘点与排空

停止旧诊断受理和任务扫描，排空旧分析及笔记任务，保留旧服务的受控访问能力。使用默认只读模式检查全部旧会话，再复查本次清单。

```sh
node scripts/b1-worker/retire.mts --db "$DB"
node scripts/b1-worker/retire.mts --db "$DB" --session "$SESSION"
```

输出为逐行 JSON。首行的 `total` 是全部旧会话数，`selected` 是本次清单大小，`assets` 为受保护资产计数。按 `group` 单独核对跨店记录，按 `remote` 确定是否有远端线程。只读盘点成功并不代表每个编号可清理。逐行确认 `blocker` 为空。

- `run-not-drained`、`notes-not-drained` 要求核对原任务的收尾与租约。不要手改状态绕过检查。
- `missing-archive` 要求先核实受影响的门店共享成果。命令检查共享成果所在轮次的归档缺口、已登记却未关联到成果的引用，以及成果与来源原件的归属、大小和内容摘要。旧缺口只精确到轮次和路径，同轮共享成果涉及的缺口需先核清。只有私有临时过程或私有成果的轮次缺件不影响退役，缺口记录随核准的旧会话清理。
- `not-legacy`、`id-collision`、`ownership-changed`、`shared-upstream` 需重新核实清单、门店归属和远端绑定。无法确认时保留记录。

## 2. 备份和恢复演练

为每次演练和执行指定独立的绝对目录，父目录必须存在，目标目录必须尚未创建。预留两份完整数据库和写日志的空间，使用受限的加密存储。盘点输出、日志和副本都仅限经授权的操作人访问。

```sh
node scripts/b1-worker/retire.mts --db "$DB" --session "$SESSION" --rehearse "$DRILL"
node scripts/b1-worker/retire.mts --db "$DRILL/before.sqlite"
node scripts/b1-worker/retire.mts --db "$DRILL/restore.sqlite"
node scripts/b1-worker/retire.mts --db "$DB" --session "$SESSION"
```

命令通过 SQLite 在线备份纳入已提交的 WAL 数据，生成原始备份 `before.sqlite`，再恢复至独立的 `restore.sqlite`，检查页面完整性、外键、会话绑定和资产数量。演练只在恢复副本撤权和清理，不联系旧服务。成功时每个选中编号均记录 `rehearsed`，原库和原始备份中仍能查到它们，恢复副本中只减少选中的旧会话。

核对新业务会话及运行、补录、经营输入、单表历史、笔记各版本、ReMe 映射和报告数量。另核对 `shared`（门店非笔记资料）、`drafts`（未绑定草稿）和 `sources`（共享成果来源关系）。抽查共享报告能打开，所引私有原件仍受限，笔记原话与版本正确，失效来源不可跳转。命令按原文补发来源包含所选会话且尚未登记资料的已保存笔记，保留被引用的文件内容。它不会提炼新笔记或恢复远端文件。

## 3. 核准后执行

仅在业务验收和恢复演练通过后执行。每次执行都重新备份和演练，再逐个处理原库。远端删除无法通过本地备份撤销。确保旧服务仍可访问，`$ORIGIN` 是已核验的旧服务 HTTPS 源，不含 API 路径。仅本机环回地址允许使用 HTTP。`$TOKEN_FILE` 是仅授权操作人可读的独立旧令牌文件绝对路径。

```sh
node scripts/b1-worker/retire.mts --db "$DB" --session "$SESSION" \
  --apply "$BATCH" --endpoint "$ORIGIN" --token-file "$TOKEN_FILE"
```

全部选中会话都没有远端线程时可同时省略两个远端参数。**有远端线程时漏传参数仍会撤销旧工具凭证**，该会话会记录 `missing-remote` 并保留本地记录。

每个会话先撤销本地经营和地图凭证，再核对旧服务快照中的线程和数据源。已结束本地执行但仍有原生追问等待答复的会话，命令核实其活动任务归属后请求停止。若停止返回 404 或 409，仍须由删除请求及后续快照确认线程消失。删除成功后在单会话事务内补发笔记、清理任务、事件、授权、私有临时内容和旧历史。外键或受保护资产数量异常会回滚此次本地清理。已撤销的凭证保持失效。

## 4. 未完成项和恢复

查看退出码与本次目录的 `journal.ndjson`，按会话读取最后一条状态。执行与演练的成功标记分别为 `removed` 和 `rehearsed`。退出码 0 表示本次命令完成，2 表示有未完成项，1 表示参数、备份、完整性或其他执行故障。进程中断时，对照原清单重新盘点，核实缺少最终状态的编号。已完成的会话不随整批失败而回滚。

- `remote-mismatch`、`unverified-active-chat`、`invalid-upstream` 或首次 `snapshot-404` 时先核对实例、数据源和线程归属。未知的 404 不能证明删除成功。
- `remote-unavailable`、`remote-not-confirmed` 或带 HTTP 状态码的失败需核对服务与访问权限。远端删除前，本地会记录已验证绑定与服务源的摘要。若删除回执丢失，重试仅在同一服务源、同一绑定且快照返回 404 时据此完成清理。
- `rehearsal-failed`、`revoke-failed` 或 `local-cleanup-failed` 时，先在副本检查外键、资料依赖、已登记的笔记版本和写入条件。不要删除重试摘要或手动恢复旧凭证。

排除故障后，只对重新盘点仍在库内的未完成编号重跑第 3 步，使用全新目录。最后再做全量只读盘点，对照获准清单、资产计数和抽查结果，确认没有未完成项后再撤去旧服务访问权限。

如需从备份恢复核验，使用 `before.sqlite` 作为只读来源，以新的目录重复第 2 步。`restore.sqlite` 已执行过清理。发现错误写入或资产缺失时停止相关写入，保全现库和日志，在隔离副本中比对并按业务记录恢复。不得用退役前的完整备份覆盖后续合法写入，也不得重新启用备份中的旧授权。
