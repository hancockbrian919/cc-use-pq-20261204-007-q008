# 通信台架离线更新台账

试制班组可以核查一份合成配置的签名、为台架排定小范围试启、复核现场回证，再决定是否扩面。材料均为无实际用途的合成字节和摘要。所有命令在受信工作站执行，名册里的操作人代号由工作站管理，数据库与独立归档由本地账号权限保护。台账只记录合成台架的办理决定，不连接或控制设备。

## 运行

使用 Node.js 22.23.4，项目只使用 Node 自带的 SQLite 与密码组件。

    node cli/bench.mjs --help
    npm run acceptance
    npm run acceptance:replace
    npm test
    npm run build

命令指定本地 SQLite 文件。数据文件是 UTF-8 JSON，文件参数用一个短横线时从标准输入读取。时间应使用包含毫秒的 UTC 文本。成功返回 JSON 到标准输出。拒绝办理时在标准错误输出 JSON，并用退出码 1。独立检查发现状态异常时用退出码 2。

## 从收录到扩面

1. 管理员用 init 建立名册，包括台架族安全阈值、班组并行上限与人员职责。用 register-key 登记签名用途、台架族、公钥和有效窗口。供应、检验和台架签名采用独立凭据。现场管理员用 enroll-station 登记台架。
2. 管理员用 accept-release 同时提交供应方签名清单和另一把密钥签过的独立检验证。清单列出每个条目的名称、字节数和摘要。证据签名使用规范 JSON，并绑定文档用途与版本。可参考 examples/fixture.mjs 里的合成来件。
3. 维护人员用 submit-plan 指定目标台架、试点、通过条件以及窗口。独立批准人用 approve-plan 确认系统返回的确定范围指纹。未通过扩面审核时，只有批准的试点可预装。stage 对照清单检查实际条目，并预留非当前槽位。activate 将本次试启和原预装绑定。
4. 现场人用 observe 提交三种带签名的回证。分别记录配置归属与隔离、时延和丢失率。回证按各自现场时间收录且绑定本次启动标识。到达截止时刻须停止收录。全部通过后，独立批准人用 confirm 确认并提高版本下限。达到试点条件后用 expand-plan 办理扩面。
5. 观测失败会取消当次试启。扩面后发生观测失败，工作单停止接受后续作业，其他尚未完成的预装或试启回到安全状态。班组也可使用 stop-trial、cancel-plan 和 sweep 收尾。超时仍占用的现场位置在 sweep 实际处理后释放。

## 台架更换与载体交割

模拟设备损坏后，工作单仍按**逻辑台位编号**（如 `bench-a`）办理；更换的是该台位上的**物理载体**。台账把逻辑台位与载体分开记账：`enroll-station` 同时登记第一代载体，每次更换产生新的载体代号与更换案例，旧载体交割后转为 `retired` 并归档当时的槽位事实。完整实办演练见 `npm run acceptance:replace`（脚本 `examples/replacement.mjs`，全部通过 CLI 实跑并逐项断言）。

1. 维护员用 `replace-station` 发起更换（材料 `station`、`reason`；别名 `request-replacement`、`station-replacement`、`replace-device`）。一个台位同时只能有一个未交割案例；办理期间 `rebind-station` 被拒绝，不能用只换签名公钥代替载体交割。
2. 若损坏时存在“已预装、尚未确认”的试点，主管（controller，须独立于发起人）用 `close-replacement` 正式收尾该工作单（材料 `replacement`、`plan`、`decision` 为 `rerun` 或 `re-review`、`note`；别名 `adjudicate-replacement`、`resolve-replacement`）。收尾会按原规则回退或取消预装，并把旧载体上的试启证据（含签名回证与摘要）归档进更换案例。
   - `rerun`：允许该**原已批准工作单**在新载体上按原范围再次预装、试启；许可绑定到具体更换案例、工作单与交割后的当前载体，`stage` 的范围校验凭此放行同一工作单的第二次办理。
   - `re-review`：原工作单对该台位永久关闭复用，`eligibility` 返回 `plan_rereview_required`；班组必须重新 `submit-plan` 并由独立批准人 `approve-plan`。
   - 没有未完事项的空闲台位可跳过本步直接交割。
3. 独立人员（controller，且不是发起人）用 `handover-station` 办理交割（别名 `complete-replacement`、`deliver-station`、`handover-replacement`），一次核准三项材料：
   - **真实载体**：`carrier: { id, proof, label? }`，载体代号与材料 SHA-256 摘要全局不得重复，也不得沿用旧载体代号；
   - **签名资格**：`key` 必须是为本台架族新登记、窗口内有效、未绑定其他台位或载体的 `station` 用途公钥，且不同于台位现行钥；
   - **初始实际槽位材料**：`factoryProof` 是合格工厂恢复材料的 SHA-256 凭据（全局一次性），新载体初始槽位（`slot` 为 `a` 或 `b`，默认 `a`）以版本 0 的工厂态建立并登记凭据。
   交割把旧载体槽位快照归档后重置台位槽位、切换到新钥与新载体；**`station.floor` 原样携带**，新载体的版本下限不得低于原台位曾经确认的下限（即使初始槽位是合格工厂恢复材料）。
4. 交割后旧载体不能再办理现行业务：台位现行签名资格已指向新钥，旧钥对新试启的回证在签名范围校验处被拒（`key_scope`），指向旧试启的迟来回证因当次启动已收尾而被拒（`trial_binding`）；新旧试启各有独立 nonce，引用旧预装请求号不能激活新试启（`activation_stage`）。不同物理载体的预装或回证不能拼成同一次试启。旧载体上**已经真实产生**的证据仍完整保留并可审计。
5. 班组在新载体上重新 `stage` → `activate` → 三种 `observe`（使用新台架钥）→ 独立 `confirm`；确认后下限按新版本抬升，且不会低于携带下限。此后原批准（同工作单原指纹与窗口）与安全下限继续参与下一次办理：低于现下限的版本在 `stage` 处被 `rollback_floor` 拒绝。

查询与核验：

- `replacement`（参数 `{ station }` 或 `{ replacement }`）返回案例状态、载体链、每项工作单的处置分类（`rerun-original-scope` / `rereview-required` / `interrupted-open` / `confirmed-history` / `continuable-original-scope` 等）与裁定记录；`replacements`（参数 `pool`，支持 `after`/`limit`/`status`）列班组更换案例。
- `replacement-proof`（参数 `{ replacement, plan }`，审计员）用**旧载体的旧签名资格**原样验签归档的中断试启证据，或核验仅预装归档。
- `carrier-evidence`（参数 `{ station, plan }`，审计员）把同一工作单的旧载体归档尝试与新载体现行试启凭据并列返回，做到新旧证据分别核验。
- `slot-custody` 新增可选参数 `carrier`：指定已退役载体代号时核验其归档槽位的原批准来路；缺省核验台位当前载体。`station` 视图新增 `carrier`、`carrierStatus`、`carrierGeneration`、`replacement` 字段。
- `audit`/`inspect`/`rebuild` 与导出归档同样覆盖载体链与更换裁定的一致性（`carrier_link`、`carrier_key`、`handover_carrier`、`floor_carry`、`rerun_link`、`archive_proof` 等问题码）。

## 隔离与证据

- 管理员能用 withdraw-key 撤回签名资格，或用 quarantine-release 隔离版本。preview-impact 可先查看对工作单和启动槽位的影响。签名资格自然到期时，窗口内已合法收录的供应与检验证继续提供历史签名依据。主动撤信会影响先前签发的相关版本。
- 已确认的旧槽位可作为合格的恢复位置。没有可信槽位时将台架标为阻塞。recover-factory 以独立凭据记载工厂恢复，仍保留原先已确认的版本下限。台架签名资格失效后可由批准人按 rebind-station 办理换钥。
- 批准人使用 isolate-station 暂停单台台架办理更新。另一名批准人使用 clear-station 解除暂停，需要带当前设备签名、暂停记录和可信槽位的现场凭据。
- 查询文档包含 view 与 args。可查询 station、plan、plans、eligibility、pool-load 与 station-isolations；台架更换另可查询 replacement、replacements、replacement-proof 与 carrier-evidence，slot-custody 可用 carrier 参数核验退役载体的归档槽位。带分页的结果用 after 与 limit 读取。审计人员通过 release-evidence、trial-proof、replacement-proof、carrier-evidence 和 slot-custody 分别核对收录签名、现场回证、旧载体归档证据、新旧证据分离以及槽位的原批准来路。历史上确实收到的证据得到保留，现时可用性单独核查。
- audit 会核对原流水及派生状态，rebuild 可依据原流水修复派生状态，inspect 检查业务关联。独立保存 audit 返回的 seq 和 hash，作为 export / restore 的可信检查点。as-of 可按较早流水位置查询当时的状态。相同人员以原请求号与原材料重试会得到原办理结果。
