# 进展与遗留总账

## 0. 当前状态

- **最新 S 收敛状态（2026-12-28 S-CONVERGE 收敛批完成，本条为最新有效口径）**：产品行为冻结提交 **`FIX2_COMMIT = e51f17c0b032bd179c8fa3555b59b71aea9a3ffd`**（含 `c5da741` 全部 S 软件项与首轮 G3 修复 + 本批 `/assistant` 温度/登录恢复、SPA 路由代次与 ViewTransition 拒绝、`acctAutoSync` 5min 文案及测试基建剪枝）。两份独立裁决并列：`code-audit verify --strict` PASS（P0/P1=0，40 条非阻断 P2/P3 已逐条入 `remaining-items.json` 披露）与 TPIR `final_dod=CONDITIONAL_PASS`（独立性上限 `asserted/degraded/shared`，非 PASS）；本批非修复确认 `F-01..04` 与 `CA-01..05` 全 closed、前轮 3 F + 4 CA `partial` 修正探针重确全 closed，全量 `test:full` 唯一一次实测 `TEST_FULL_RC=0`（18/18 与 26/26 `flaky=0`），官方 `--closing`/`check_telemetry`/`check_batch` 全 `ok:true`，双向对账 0 孤儿（`docs/reviews/2026-12-28/07-s-converge-dual-check.md` 与 `reconciliation-s-converge.json`）。本地附注 tag `baseline-v4.19.5` 打在仅含 `docs/` 与上下文增量的最终交付提交上（不 push `origin`，`baseline-v4.19.4` 不动）。**`P-123` 人工真机与双设备签字仍 `open`，`docs/发布检查单.md` §3 全 `[ ]` 未代勾，`AC-MOB-8` 仍 `[ ]`，外部资质项仍未完成。**
- **当前 S 阶段状态（2026-12-27 起，`PLAN-S` → S 整改）**：用户已拍板「S1-A，自行评估推进所有 S 项，完成后再复核完成度和功能地图」——按 `docs/S1-S3整改可行性与批次方案.md` 推进 S1/S2/S3 全部软件与工程项（外部资质继续排除）。目标扩展版本升级为 **`4.19.5`**（`check-version` 已 PASS），已用门禁 `item-add` 合法登记 **30 个 `N-1xx` 新修复项**（`N-101`–`N-131` 去掉决策保留项 `N-126`，初始 `open`；P1×10 / P2×17 / P3×3），另有保留现状论证项 `N-126`（`<all_urls>` 保留）与 `N-32`（上帝模块不在内测前大拆）记录在方案文档 §1 不占未修台账。30 个 `N` 项后续已全部经非修复确认 `closed` 并移入 §3.1，下方 §2 未决表现仅含 **1 项** `P-123`；上方机器文案“首评 64 项”是首轮固定模板字面，总账 ID 集合已由门禁自动同步与 `state.items` 严格相等（`check-progress.mjs` 实测 PASS）。新发现关闭必须由非原修复者独立确认，不代签 `P-123`。
- **历史基线状态一句话（2026-12-27 更新）**：首评 64 个主项中 **64 个软件/测试/配置/文档项已全部由非修复者独立确认 `closed`**（见 §3.1）；唯一未关闭项 `P-123` 是**字面人工真机与双设备人工签字**（AI 有头等效自动化已 `12 PASS / 0 FAIL`，但不代人工勾选，`open` 保留）。当前 HEAD 为 `666eda4d24f3572f7505da92d7af4d0c3aabb2a5` 及其后续文档/上下文提交，本地附注 tag **`baseline-v4.19.4`** 已打（解引用 `666eda4`）；行为验证冻结快照为 **`AFTER5 = 48d383e6577a57a1f8f949800b13b3de4a4db501`**，其后提交与 `AFTER5` 的 296 个 `scope_in` 文件字节完全一致。未 push `origin`（`origin` 为本地 bare 仓，本地 master 领先 `origin/master` 205 个提交）。
- **复评与验收口径（两线并列，不合成单一 PASS）**：TPIR 行为线机械裁决 **`CONDITIONAL_PASS`**（独立性上限 `asserted/degraded/shared`；`full_regressions` 整链 = 1，首跑 `test:all` 在 `smoke` 60s 冷启预算处中断致尾部两脚本 `&&` 短路，同一未改字节快照尾部 3 脚本单步实测 `smoke 463/0`、`test:aistop 2/0`、`test:ext 12/0` 全 rc=0，`e2e-all` 独立整链 rc=0，完整披露见 `docs/reviews/2026-12-26/04-post-remediation-dual-check.md`）；code-audit 修复后新台账 `artifacts/review-fixed/.audit` `verify --strict` exit 0（`P0/P1/P2 active=0`、`l1_done=93`，13 条 P3 提示保留；首评原 `.audit` 未动）。仍未执行：本机 Docker daemon 镜像构建/compose 实起、真实 Hyperswitch 生产/SMTP 公网实连、人工 P-123 签字。
- **当前阶段（ARCH-DOC-MOB，仅审查与文档，不改运行代码）**：功能地图核心本地闭环与云端骨架达成设计目标，架构「局部腐化未坍塌」但范围中度溢出、复杂度局部叠加、资源存在无界增长缺口；内测准入结论为**有条件进入小范围白名单封闭测试**（需先满足跨账号隔离/单人单 Profile、同源与部署配置锁定、SMTP 验证、内测须知披露等前置条件，不建议直接无门槛公测）。本轮新发现问题（跨账号串号覆盖云端、Web 阅读器缓存兜底缺失、PWA 离线壳失效、`N-01`「查看云端版本」404 等）**尚未改代码修复**，统一汇总在 **`docs/reviews/2026-12-27/01-功能架构核实与上线测试差距报告.md`**，移动端方案见 **`docs/移动端整体与UI方案.md`**（上述新发现均未混入 §2/§3.1 首评台账，待产品负责人拍板排期后如需正式跟踪再经 `item-add` 门禁登记）。
- **首评时点历史记录（2026-12-26 BASE `33e9540e6c9a96dc1849e14c07a3eaf537956ed0`，已被上述整改结果取代，仅留作溯源）**：当时首评结论为 NO-GO（TPIR `DoD=FAIL`、code-audit 对账后活跃 39、全量 E2E `exit=1`、人工真机未执行）；软件问题去重后 63 项（P1=14、P2=42、P3=7）+ 1 项人工流程门禁（`P-123`）。历史审查隔离位置：`.git/moox-audit-quarantine-2026-12-26/repo/`；首评权威报告（哈希锁定只读）：`docs/reviews/2026-12-26/REPORT.md`（原相对引用名 `REPORT.md` 已写全路径），机器映射：`docs/reviews/2026-12-26/master-mapping.json`。

## 1. 轮次日志（倒序）

| 轮次 | 日期 | 范围 | 结论与证据 | 状态 |
|---|---|---|---|---|
| R-2026-12-28-S-CONVERGE | 2026-12-28 | 用户「继续」授权独立新预算收敛批：修 G3 新报 4 条 `/assistant` P2 与 SPA 路由/ViewTransition、`acctAutoSync` 文案与测试基建；非修复四步确认 + 前轮 partial 修正探针重确；全量回归与 fix2 L1 | `07-s-converge-dual-check.md`、`reconciliation-s-converge.json`、`evidence-s-converge/`；`FIX2_COMMIT=e51f17c`；TPIR `CONDITIONAL_PASS`、code-audit `verify --strict` PASS、全量 `test:full` `rc=0`、本地附注 tag `baseline-v4.19.5`（不 push） | 收敛闭环完成（`P-123` 人工与外部资质边界仍保留） |
| R-2026-12-27-S-REMEDIATION | 2026-12-27 起 | S1 路径 A 起步推进 S1/S2/S3 全部软件与工程项（`PLAN-S` + Wave S-A/S-B + 集成全量 + 独立确认 + Playbook 双检 + 功能地图复核） | 方案 `docs/S1-S3整改可行性与批次方案.md`；30 项 `N-1xx` 经 `item-add` 入总账并已全部独立确认 closed；目标版本 `4.19.5`；首轮 TPIR `FAIL` 历史保留在 `05`/`06` 并由 `07` 收敛批承接闭环 | 软件项与非修复收敛已由后续 S-CONVERGE 完成（`P-123` 人工与外部资质边界保留） |
| R-2026-12-27-ARCH-MOB | 2026-12-27 | 功能地图与架构健康核实 + 文档对齐 + 移动端整体/UI 方案 + PM/Dev/Mobile 三席 subagent 新审查 | `docs/reviews/2026-12-27/01-功能架构核实与上线测试差距报告.md`（含主控复核修正与新发现分级表）；`docs/移动端整体与UI方案.md`；本节点不改产品代码，保持 296 个 `scope_in` 与 `AFTER5` 字节一致；新发现项待产品负责人决策排期 | 审查与文档交付节点（代码整改未在本节点执行） |
| R-2026-12-26-REMEDIATION | 2026-12-26~27 | 63 项软件/配置/测试/文档修复 + 1 项人工流程项处置 + Playbook 双检复评 | 64 软件项独立确认 closed（`closure-evidence.md`）；`04-post-remediation-dual-check.md`（TPIR `CONDITIONAL_PASS` 与 code-audit `verify --strict` exit 0 并列）；`p123-automation-evidence.md`（12/12 自动化等效，人工签字保留 open）；本地 tag `baseline-v4.19.4` | 复评闭环完成，剩余 P-123 人工签字待有权人执行 |
| R-2026-12-26-AUDIT | 2026-12-26 | 隔离 52 项历史产物 + 基线实跑 + 三路独立审查 + 双检 + 主控逐条复核 | `docs/reviews/2026-12-26/REPORT.md`（首评去重后软件/测试/配置/文档问题 63 项：P1=14、P2=42、P3=7；另有 1 项人工流程门禁）；首评双检 `.audit` verify strict exit 0、TPIR DoD FAIL；跨源源记录 orphans=0 | 首评已完成（结果已被后续 REMEDIATION 行取代） |

## 2. 遗留总表（跨轮累积，按方面分组）

> 本表由 `tools/check-context-gate.mjs` 按 `docs/context/state.json` 同步（与首评 64 项 ID 一致）。「关闭」必须移入第 3 节并附证据路径；修复者不得自行宣布独立关闭。

### 2.1 优先级 P1（0 项未关闭）

| ID | 方面 | 问题摘要 | 证据/首要锚点 | 状态 |
|---|---|---|---|---|

### 2.2 优先级 P2（11 项未关闭）

| ID | 方面 | 问题摘要 | 证据/首要锚点 | 状态 |
|---|---|---|---|---|
| `P-123` | 人工真机与双设备验收 | 发布检查单 §3 四项真机必测 + 双设备 5 条未由人工执行签字（不可由自动化替代） | `docs/发布检查单.md:32` | 未修 |
| `A-201` | code-audit correctness | [L1:c4c308:f4f26a] openMainPage 在普通窗口主页 homePages 为空但存在隐身窗口 Moox 页时，pool 退化为 anyPages，此处 pool[0] 兜底选中隐身标签并聚焦；与 1081-1083 行注释明确「隐身 | `js/background.js:1090` | 修复中 |
| `U-201` | UI/移动端触控热区 | AC-MOB-8 主题/语言等图标按钮 ≥40px 触控目标线达标（实测修复而非改判据） | `docs/验收标准-v4.16.md AC-MOB-8; css/` | 修复中 |
| `A-202` | code-audit concurrency | [L1:4a9937:da9d5d] 过期条目在墓碑锁外读取且入锁后不复核：若并发还原已 touch 并清除墓碑，此处仍写入更晚 stamp 的墓碑，下次同步按 LWW 误删已还原清单。 | `js/sw/trash.js:86` | 修复中 |
| `A-203` | code-audit correctness | [L1:4e63e8:043112] WebDAV Basic 鉴权直接用 btoa(`${user}:${password}`)，btoa 只支持 Latin1 字符；当 WebDAV 用户名或密码含中文/日文/emoji 等非 Latin1 字符时抛 I | `js/sync.js:256` | 修复中 |
| `A-204` | code-audit correctness | [L1:7a703e:10e5ca] 销毁前备份先 rmSync 删除已有旧 .bak 再执行 VACUUM INTO；若新备份失败（如磁盘满），旧备份已被删且新快照未生成，而 catch 仅告警返回空串后 bootModeGate 仍继续不可恢复的 pur | `server/src/services/mode.ts:279` | 修复中 |
| `A-205` | code-audit correctness | [L1:e8c33d:89d5c1] qrContent 未像 payUrl 一样拼接 #t=<sandboxToken>：支付弹窗复制链接复制 qrContent，打开后无 token，被收银台直接判为无效票据。 | `server/src/services/payments.ts:111` | 修复中 |
| `A-206` | code-audit correctness | [L1:7a6a2c:55665b] load() 未用 try/catch 捕获 api() 的网络/超时 reject（api 超时与断网会 throw 而非返回状态对象），且入口为 void load()；一旦请求 reject，用户中心永久停留在“加 | `server/src/web/account/account.js:408` | 修复中 |
| `A-207` | code-audit concurrency | [L1:3f95b2:e6e12b] 删除会话未清理其 900ms saveSoon 定时器也未中止在途生成：DELETE 成功后定时器以更新的 updatedAt 再 PUT，超过删除墓碑使云端会话复活。 | `server/src/web/assistant/ai.js:149` | 修复中 |
| `A-208` | code-audit correctness | [L1:3f95b2:aef682] 启动时 get-session 的 api() 未 try/catch：网络失败或30s超时 reject 时产生未处理拒绝，且 #app 与 #auth 默认均 hidden，页面永久空白。 | `server/src/web/assistant/ai.js:699` | 修复中 |
| `A-209` | code-audit correctness | [L1:364828:330801] OTP 登录与注册验证遇 ACCOUNT_PENDING 时硬编码 target 为 '/app'（第214、279行），未像密码登录 showAuthError 与 finishLogin 那样传 explicitNe | `server/src/web/login/login.js:214` | 修复中 |

### 2.3 优先级 P3（35 项未关闭）

| ID | 方面 | 问题摘要 | 证据/首要锚点 | 状态 |
|---|---|---|---|---|
| `P-201` | 文档/手册路径表述统一 | OBS-MANUAL-SHORTPATH: docs/使用说明.md:14 简写统一为「数据管理 → ☁ 云」与正文/FAQ 一致 | `docs/使用说明.md:14` | 修复中 |
| `U-202` | Web/内嵌视图样式钩子 | OBS-EMBED-CLS: /assistant?embed=1 加载时正确切换 body.embed class 使 CSS 内嵌规则生效 | `server/src/web/assistant/ai.js; assistant.css` | 修复中 |
| `A-210` | code-audit correctness | [L1:c73a0a:a78a05] 验证码登录按钮 onclick 中 busy(this, () => tryCall(...)) 未像密码/找回/注册三个面板（424/466/528行）附加 .catch；tryCall 在 msg 展示错误后会重新 | `js/account.js:399` | 修复中 |
| `A-211` | code-audit correctness | [L1:23e133:c9078b] changePassword 轮换 token 落盘时未保留 session.uid（登录/验证/OTP 登录路径均写入 uid），导致改密后 sessionUidOf(session) 返回空，每次同步需额外请求 /g | `js/auth.js:357` | 修复中 |
| `A-212` | code-audit maintainability | [LOG001:c4c308:2b3073] console.log 输出(确认是否应改为日志) | `js/background.js:210` | 修复中 |
| `A-213` | code-audit correctness | [L1:c4c308:2ae6cb] readlater.markRead（740 行）与 readlater.update（750 行）用 x.id === id 严格比较，而同文件 readlater.remove（606 行）、readlater.ba | `js/background.js:740` | 修复中 |
| `A-214` | code-audit maintainability | [LOG001:4a9937:34a50e] console.log 输出(确认是否应改为日志) | `js/sw/trash.js:91` | 修复中 |
| `A-215` | code-audit maintainability | [LOG001:06e89d:f06d83] console.log 输出(确认是否应改为日志) | `js/theme-boot.js:14` | 修复中 |
| `A-216` | code-audit correctness | [L1:dbdfce:aedcd7] 脚本仅有 set -e，全部 curl 均未加 --fail/--fail-with-body；遇到 HTTP 4xx/5xx（如 429 限流、403 注册门控）curl 退出码仍为 0，reg() 静默继续用空/错误 | `server/scripts/seed-walkthrough.sh:35` | 修复中 |
| `A-217` | code-audit testability | [L1:510197:80e497] smoke 门禁 11.9.4/11.9.5 直接请求真实外部站点 https://example.com/ 并断言正文包含特定英文串（以及连续20次循环触发限流），离线/受限网络或对方页面文案变动即导致发布冒烟失败，尽 | `server/scripts/smoke.mjs:1256` | 修复中 |
| `A-218` | code-audit testability | [L1:2ef36e:ac5d6a] 就绪探测只检查固定端口健康响应且不核对子进程存活：端口被既有实例占用、子进程启动失败时，脚本会把既有服务当测试目标并造成脏数据或误判。 | `server/scripts/xcheck.mjs:99` | 修复中 |
| `A-219` | code-audit correctness | [L1:2346b3:1eebf7] 会话列表仅按 userId 查询未过滤 expiresAt：未清理的已过期会话仍出现在 v1 会话列表，并被第273行计为 tokens 数量。 | `server/src/routes/legacy-v1.ts:230` | 修复中 |
| `A-220` | code-audit maintainability | [MNT001:98a57a:6f12fb] 技术债标记 | `server/src/routes/pay.ts:206` | 修复中 |
| `A-221` | code-audit maintainability | [LOG001:7a703e:524cca] console.log 输出(确认是否应改为日志) | `server/src/services/mode.ts:283` | 修复中 |
| `A-222` | code-audit maintainability | [LOG001:7a703e:4cf1a1] console.log 输出(确认是否应改为日志) | `server/src/services/mode.ts:286` | 修复中 |
| `A-223` | code-audit maintainability | [LOG001:7a703e:d865b1] console.log 输出(确认是否应改为日志) | `server/src/services/mode.ts:308` | 修复中 |
| `A-224` | code-audit maintainability | [LOG001:7a703e:c7b7ce] console.log 输出(确认是否应改为日志) | `server/src/services/mode.ts:311` | 修复中 |
| `A-225` | code-audit maintainability | [LOG001:7a703e:4a1a3d] console.log 输出(确认是否应改为日志) | `server/src/services/mode.ts:312` | 修复中 |
| `A-226` | code-audit maintainability | [LOG001:7a703e:84f75e] console.log 输出(确认是否应改为日志) | `server/src/services/mode.ts:313` | 修复中 |
| `A-227` | code-audit maintainability | [LOG001:7a703e:c7b7ce~2] console.log 输出(确认是否应改为日志) | `server/src/services/mode.ts:314` | 修复中 |
| `A-228` | code-audit maintainability | [LOG001:7a703e:a79f90] console.log 输出(确认是否应改为日志) | `server/src/services/mode.ts:317` | 修复中 |
| `A-229` | code-audit maintainability | [MNT001:e8c33d:1e7076] 技术债标记 | `server/src/services/payments.ts:72` | 修复中 |
| `A-230` | code-audit maintainability | [MNT001:e8c33d:7dac75] 技术债标记 | `server/src/services/payments.ts:115` | 修复中 |
| `A-231` | code-audit correctness | [L1:7a6a2c:86bf60] revokeOne 先将按钮 disabled 再 await api() 却无 try/catch；网络/超时异常时函数经 void revokeOne 抛出未处理 rejection，且恢复按钮 enabled 的分 | `server/src/web/account/account.js:319` | 修复中 |
| `A-232` | code-audit correctness | [L1:0eb9dc:85ba5d] 模块顶层直接 decodeURIComponent 解析路径末段且未包 try/catch；若访问路径含未编码的 % 等畸形转义序列，同步抛出 URIError 中断整个脚本执行，boot() 不再运行，收银台页无任何错 | `server/src/web/cashier/cashier.js:10` | 修复中 |
| `A-233` | code-audit correctness | [L1:e2a1e8:12f86e] 门控卡点击刷新审核状态时，分支判断用的是当前 u.role，但提示文案分支用的是闭包捕获的初始 isDisabled；若待审批用户在页面停留期间被管理员封禁（或反向状态切换），会错误显示「尚未通过审核」而非「已停用」。因 | `server/src/web/common.js:515` | 修复中 |
| `A-234` | code-audit correctness | [L1:e2a1e8:aef682] renderNav 探测登录态的 api() 未包 try/catch（调用方 ai.js 顶层未 await 直接 renderNav('ai')）；断网或超时 reject 时导航用户区永久停留在加载中提示并触发未处 | `server/src/web/common.js:576` | 修复中 |
| `A-235` | code-audit correctness | [L1:4e1dfa:70eece] outBtn.ok 只校验 `r.height <= 48` 漏掉触控下限 `r.height >= 24`，而 touchScanInPage 又跳过 height===0 的节点，使高度塌陷为 0 的退出按钮仍可通过 | `tests/client/mobile-web-probe.mjs:385` | 修复中 |
| `A-236` | code-audit correctness | [L1:12ac8f:4ecd82] 扩展重定向链断言中的 `c.url.includes()` 未传参数，实际等价于搜索子串 "undefined"，恒不检查预期的内网/CANARY URL 片段，使该子条件形同虚设；调为 P3：仍有 calls.leng | `tests/probes/wp2-ssrf-probe.mjs:362` | 修复中 |
| `A-237` | code-audit correctness | [L1:12ac8f:a11da4] 服务端 RedirectChain 断言中的 `c.includes()` 同样未传参数，实际判断 URL 是否包含字面量 "undefined"，不能证明内网末跳 URL 未被请求；调为 P3：仍有 calls.len | `tests/probes/wp2-ssrf-probe.mjs:479` | 修复中 |
| `A-238` | code-audit testability | [L1:9cc48e:e63c24] mockHs 监听（160 行）、bundleDir/TMP 临时目录创建（134/163 行）与 esbuild.build（166 行）均位于 181 行 try 之外；一旦 esbuild.build 或动态 im | `tests/probes/wp9-final-probe.mjs:163` | 修复中 |
| `A-239` | code-audit maintainability | [LOG001:b1b4e3:fb714b] console.log 输出(确认是否应改为日志) | `tests/server-ts/s-server-mail-sync.test.ts:227` | 修复中 |
| `A-240` | code-audit maintainability | [LOG001:b1b4e3:9762e0] console.log 输出(确认是否应改为日志) | `tests/server-ts/s-server-mail-sync.test.ts:344` | 修复中 |
| `A-241` | 安全/多标签跨 Cookie 归属加固与验证 | RESID-MULTITAB-COOKIE: 共享 Cookie 多标签场景归属隔离验证与安全加固（ownerId 一致性校验/跨 Cookie 注入断言） | `server/src/routes/sync.ts; js/sw 推送与归属逻辑` | 修复中 |
| `A-242` | 测试运维/真实 Docker 构建与运行验收 | ENV-DOCKER-DAEMON: 在 GitHub Actions Ubuntu runner（具备真实 Docker daemon）执行 docker build / compose up，验证非 root USER node 写 /app/data、重启持久化与容器内 Chromium | `server/Dockerfile; server/docker-compose.yml` | 修复中 |

## 3. 关闭记录（防止重复讨论）
### 3.1 本轮整改已关闭项（机器同步，关闭依据见证据路径）

| ID | 方面 | 问题摘要 | 关闭批次/确认方/证据/时间 |
|---|---|---|---|
| `A-101` | security/支付门控 | 非 sandbox 支付驱动回退 SandboxGateway 签发票据，v1 沙箱完成回调漏 sandboxOnly 守卫，可在支付关闭(off)时免费升级 Pro（TPIR 原判 P0） | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.220Z
| `P-101` | testability/发布门禁阻断 | SW-05 仍断言旧菜单 ID 与数量 ≥15，node tests/sw/messaging.mjs 确定性 exit 1，卡断 test:all/test:full 链；SW 残留不可达旧菜单分支 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `U-101` | correctness/Web 登录注册旅程 | 登录页注册/状态链接指向已 404 的 /ai、/status，页面本身无注册流程致 Web 新用户注册死路；普通用户从 / 登录后被默认 next=/console 送进 403 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-101` | UI/接口死入口 | 移除「查看云端版本」坏入口与死代码（后端无对应接口必报404） | 批次 BATCH-S-INT；确认方：confirm-sA；证据：`docs/reviews/2026-12-27/confirm-sA.md`；关闭时间 2026-12-27T19:50:29.117Z
| `A-102` | security/账号审批与授权一致性 | 审批门控多份手抄分叉：v1 鉴权与 AI 处理器漏查 pending 使未审批账号可调用上游 AI/下单支付；requireUser 域亦不拦，且配置开关无文档、状态码互斥 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.523Z
| `P-102` | testability/发布门禁阻断 | extension-boot 在 3 项断言全过后仍因 rmSync(Profile) EBUSY 崩溃且退出码为 1；默认 Edge 参数缺策略禁用旗标 CDP 不可达，BOOT-01 可空过 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `U-102` | correctness/误导性数据恢复承诺 | 用户手册承诺“浏览器清理防护默认开启、清了能自动回来”，该实现与测试早已整体回滚删除，当前代码对 chrome.storage.sync 零调用 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-102` | 跨账号数据归属隔离 | Web mxAppState 与扩展快照/游标无 ownerId 隔离导致换号串号覆盖云端 | 批次 BATCH-S-INT；确认方：confirm-sA；证据：`docs/reviews/2026-12-27/confirm-sA.md`；关闭时间 2026-12-27T19:50:29.121Z
| `A-103` | security/SSRF 过滤绕过 | 扩展 SW isPrivateHost 漏剥尾点与 IPv4-mapped IPv6 十六进制形态，localhost. 与 [::ffff:7f00:1] 可绕过内网拒绝并读回本机服务正文 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-103` | testability/E2E 发布门禁大面积失真 | 7 个 E2E 套件连续两跑失败使 test:e2e-all exit=1：根因集中在测试选择器未跟上共享图标组件/AI 模态框重构、审批夹具未适配、无 BOM 中文脚本被 PS5.1 读乱，并造成关键旅程覆盖空洞 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `U-103` | correctness/UI 层级遮挡 | 主控新发现（A3）：AI 设置模态框内打开提示词库时，弹层 .ai-popmenu 以 z-index:60 挂在 body 下，被 z-index:2147483600 的模态遮罩完全盖住、鼠标无法点击 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-103` | 订阅到期云同步边界 | Pro 到期后 GET pull 也 403，到期账号缺乏只读宽限期找回云端备份 | 批次 BATCH-S-INT；确认方：confirm-sA；证据：`docs/reviews/2026-12-27/confirm-sA.md`；关闭时间 2026-12-27T19:50:29.121Z
| `A-104` | security/商业权益越权 | 不对外售卖的 0 元 internal 内部档可被普通用户下单并沙箱支付成功，立即获得 10 万次/日 AI、99 设备等权益；公开 /plans 也泄露 internal | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-104` | security/architecture 默认生产部署配置组合 | 主控新发现（A3）：官方 docker-compose 设 NODE_ENV=production 却不设 MOOX_MODE，实测默认起服 mode='local'、沙箱支付开启、v1 默认开启并全网卡监听——演示配置组合叠在正式进程上 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `U-104` | security/商店权限披露合规 | manifest 声明 unlimitedStorage 权限，但商店提审材料《权限用途说明》权限表漏披露该项且版本仍写 v4.18.6，aipage.js 注释也称无此权限 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-104` | 生产沙箱支付残余门控 | 非 compose NODE_ENV=production 未显式设 MOOX_MODE 时沙箱仍放行且 warnings 为空 | 批次 BATCH-S-INT；确认方：confirm-sA；证据：`docs/reviews/2026-12-27/confirm-sA.md`；关闭时间 2026-12-27T19:50:29.121Z
| `A-105` | security/限流绕过与伪造来源 IP | 生产 trustProxy 布尔 true 信任任意代理链，伪造 X-Forwarded-For 完全绕过登录/注册/IP-OTP 限流并污染审计 IP；compose 默认把 8787 绑到所有网卡 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-105` | concurrency/resources 同步冲突重试风暴 | Web 工作台 409 冲突后立即无条件递归 doPush（不查拉取是否成功、无上限无退避），毫秒级发起数百次请求；5xx 路径又无重试 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `U-105` | correctness/全局命名空间污染 | rl-assistant.js 未声明模块级面板状态变量 open（全文无 let/const/var），默认开启下面板初始化即把宿主 window.open 覆盖为布尔值并与全局耦合 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-105` | 注销隐私残留 | 注销后 verification 邮箱、审计 actor 明文邮箱与 ai_usage_log.user_id 未清理或匿名化 | 批次 BATCH-S-INT；确认方：confirm-sA；证据：`docs/reviews/2026-12-27/confirm-sA.md`；关闭时间 2026-12-27T19:50:29.121Z
| `A-106` | correctness/同步 LWW 与数据覆盖 | 清单修改时间字段双轨错乱：touch 只写 time、改名只写 updatedAt、Web renameList 改 time、两端 merge 比较键不同，致刚编辑被远端旧值回滚、还原项被云墓碑再删 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `U-106` | correctness/配额错误反馈缺失 | 悬浮助手 429 配额文案读 e.body 且未解析 JSON，而 ai-stream 提供的是 responseBody 字符串——双重不匹配致配额耗尽时配额提示恒为空 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `P-106` | concurrency/内存无界增长 | FixedWindowLimiter 的 #hits Map 永不删除过期键，过期键仅在同 key 再来时覆盖，随不同来源 email/IP 单调累积导致常驻内存无界增长；配套限流权重双 check 半扣不退 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `N-106` | 注销清理事务原子性 | 注销 beforeDelete 清理未显式包事务存在半清理风险 | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.302Z
| `A-107` | correctness/concurrency 超时与副作用错配 | sendMsg 默认 5s 超时短于 SW HTTP 30s 与后端长任务，超时只让页面报错而 SW 副作用继续；遇 port closed 还自动重发非幂等操作（假失败、重单/重试扣配额/重复导入） | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `U-107` | correctness/Web 助手请求与乐观更新 | Web 助手删除会话未等结果且失败不回滚（乐观移除被服务端复活且无提示）；流式 fetch 写死 credentials:'same-origin' 与跨源 mxApiBase 下 cookie 口径冲突 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `P-107` | performance/SQLite 全量拉正文与 N+1 | AI 会话每次写入容量检查把其他会话全部消息正文拉入 JS 逐条算字节；pullSessions 按会话逐个查消息产生 N+1 查询 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `N-107` | 生产 SMTP 静默回落 | SMTP 未配置生产发码假成功并落明文 outbox 且 O(n²) 全文件重写无清理 | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.306Z
| `A-108` | correctness/AI 核心工作流与数据落盘 | 主控新发现（三路漏检）：paintActivePrompt 定义在 main() 闭包却被外部函数调用——选用提示词后 AI 回复已显示但不落盘（messages 为空）、抛 ReferenceError 且徽标状态失真 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `P-108` | performance/correctness 预解析放大与伪幂等资产 | 保存即预解析无 GET 预查直发 POST 放大服务端抓取与配额；服务端 upsert 伪幂等每次删旧图重建随机 ID（旧缓存 HTML 图片 404、contentHash/ETag 恒变使 304 失效）且串行下图超时失控 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `U-108` | concurrency/Web API 封装无超时 | Web 共享 api() fetch 封装无默认超时也不透传外部 signal，服务端半开/挂起时请求 Promise 永久悬挂 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-108` | 设置跨上下文写竞态 | saveSettings 锁仅同上下文有效，整包覆盖导致并发写丢键 | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.306Z
| `A-109` | correctness/菜单动态状态 | 菜单拆出模块 menus.js 使用未定义未导入的 isValidUrl，空 catch 吞错使多标签窗口下 4 项右键菜单动态置灰静默失效 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-109` | performance/进程内缓存无界键 | pageEligibleCache 以 tabId/url 为键只 set 不 delete，30s TTL 只在同键命中时判断，SW 活跃期间随不同导航 URL 数无界累积 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `U-109` | style/文档配置与版本口径漂移 | 手册/规格/README 与配置/路由漂移汇总包（含 options.html 缺失、版本表、菜单结构描述、幽灵支付函数名、README SMTP/notify/smoke 计数、商店占位等） | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-109` | 日常多代备份缺失 | 仅切模式清库前单份覆盖 bak，需工程化多代一致性备份脚本与恢复自检 | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.306Z
| `A-110` | correctness/覆盖导入与同步复活 | 覆盖导入先写旧项墓碑再清空全部墓碑，覆盖删掉的旧数据在下一次云端合并被当新项拉回复活；列表覆盖还在页面上下文直接写库 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-110` | performance/批量操作 N+1 与全表 IPC | 删除分组逐条发 readlater.update（全表读改写+整表回传）且已有 readlater.batch 未用；批量加稍后读逐条 RPC；remove 单条连读两次全表 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `U-110` | style/代码注释与 L0 提示项校准 | 代码注释/错误文案/超时参数失真与 TODO 清理，附 code-audit L0 提示项（14 条）人工校准去向（不为凑台账全改代码） | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.245Z
| `N-110` | 测试门禁短路与 flaky | test:all && 链短路漏跑尾部套件、smoke 冷启 60s 不足、两套 PS 固定 sleep/端口 flaky | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.306Z
| `A-111` | correctness/导入校验与规范化 | readlater.importMerge 漏 http(s) 协议白名单、id 类型归一与字段类型校验，并漏调 scheduleAutoSync，与非合并导入路径规则不一致 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-111` | testability/断言假绿门禁 | assertions.mjs 末尾恒 process.exit(0) 使失败断言也通过 && 链；默认 F-11-a 因无 claims.md 跳过变成 29/29+1SKIP 而非 AGENTS 30/30 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `U-111` | style/correctness 小错误处理与边界解析 | 边界解析与错误回退小项包：IPv6 Host 端口剥离错误、hash 畸形 URI 崩溃控制台、审计下拉漏动作、外部取消误报超时、未知错误码与裸 console 日志、票据端点鉴权顺序 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.245Z
| `N-111` | 退款确认文案误导 | 退款确认弹窗漏写立即重算并回收订阅权益（zh/en） | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.307Z
| `A-112` | correctness/分组层级完整性 | 删除父分组仅清空直接条目 groupId 并删除本组记录，未上提子分组 parentId，导致子分组悬空并从分组树/筛选入口不可达 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-112` | testability/漏登守卫空转 | check-progress.mjs 三个来源全部不存在时全部 SKIP 仍输出 SUMMARY missing=0 并 exit 0，在发布检查单 ⛔ 门禁中形同虚设 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `N-112` | MOOX_BETA 契约错位 | 客户端 beta 只加提示不隐藏/禁用购买按钮且与注释示例不符 | 批次 BATCH-S-INT；确认方：confirm-sC；证据：`docs/reviews/2026-12-27/confirm-sC.md`；关闭时间 2026-12-27T19:56:23.444Z
| `A-113` | correctness/LWW 时间戳防伪造 | AI 会话 PUT 未钳制客户端未来 updatedAt：未来时间戳可绕过删除墓碑复活会话并把所有后续正常更新判为 stale 锁死 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `P-113` | testability/已有检查未接入测试链 | test:all 未接入 tsc --noEmit、tests/shared 三个纯函数单测与 check-tokens 一致性门禁（手动实跑均通过但 CI 链根本不调） | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `N-113` | 未注册 OTP 新手引导 | 默认验证码 tab 对未注册邮箱裸报 INVALID_OTP 无内联注册引导 | 批次 BATCH-S-INT；确认方：confirm-sC；证据：`docs/reviews/2026-12-27/confirm-sC.md`；关闭时间 2026-12-27T19:56:23.448Z
| `A-114` | correctness/会话云同步收敛 | aiCloudPush 把服务端 HTTP 200 {saved:false}（LWW 拒绝/墓碑拒绝）当成功返回 true，调用方据此删本地墓碑且不合并重推，服务端又不广播 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `P-114` | testability/E2E 汇总器失真与路径硬编码 | e2e-all 汇总器可吞早停失败、丢弃失败子进程 stdout、硬编码主仓 ExtensionDir 使副本误测主仓且无 notRun 统计；28/30 个 PS1 默认硬编码主仓绝对路径 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.245Z
| `N-114` | Web 阅读器缓存回退与退出 | Web 阅读器不回退 GET /rl/article 陈旧缓存且缺底部关闭与系统返回 | 批次 BATCH-S-INT；确认方：confirm-sC；证据：`docs/reviews/2026-12-27/confirm-sC.md`；关闭时间 2026-12-27T19:56:23.448Z
| `A-115` | correctness/SSE 流终止处理 | aiChatStream 收到 SSE [DONE] 只 break 内层 while，外层仍继续 await reader.read() 直到连接关闭或空闲超时 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `P-115` | correctness/测试计数脚本错误 | 18 个 PS 测试脚本未用 @() 包裹 $failed，恰 1 条失败时 $failed 为单 Hashtable，.Count 返回键数 3，把 1 失败算成 3 失败（实跑复现） | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.245Z
| `N-115` | PWA SW 离线壳失效 | SW 零预缓存、固定 VER、缓存写未 waitUntil、fallback 可为 undefined 致断网 ERR_FAILED | 批次 BATCH-S-INT；确认方：confirm-sC；证据：`docs/reviews/2026-12-27/confirm-sC.md`；关闭时间 2026-12-27T19:56:23.448Z
| `A-116` | correctness/流完整性 与配额契约一致 | AI 翻译流在上游中途断流/异常后伪造 [DONE] 正常收尾（与自身超时兜底注释相反），断流配额回滚与 CONTRACT/旧注释口径三方不一致 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-116` | testability/ESM 门禁扫描范围污染 | check-esm.mjs 全根目录递归收集 .js 未排除 _tpir 等工作目录，评审期间同一产品源码解析数从 89 漂到 384/418（AUD 实测也曾 176），门禁被非产品副本污染 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `N-116` | Web AI SSE 断流丢稿与超时 | Web assistant 独立 SSE 断流 partial 不入库且缺客户端流超时 | 批次 BATCH-S-INT；确认方：confirm-sC；证据：`docs/reviews/2026-12-27/confirm-sC.md`；关闭时间 2026-12-27T19:56:23.449Z
| `A-117` | concurrency/resources 上游无超时与假 signal | AI 代理上游 fetch 无超时且 signal 三元式恒传 undefined（配合普通对象假 signal），上游挂起或客户端断开时连接与预留配额无限悬挂 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-117` | architecture/ESM 循环依赖 | 基础存储/加密/HTTP 模块 js/common.js 反向 import js/auth.js 的 getSession，而 auth.js 又 import common.js 8 个基础函数，形成直接双向 ESM 环 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `N-117` | 审计与用量流水无界增长 | audit_logs 与 ai_usage_log 只插不删无保留期 GC | 批次 BATCH-S-INT；确认方：confirm-sA；证据：`docs/reviews/2026-12-27/confirm-sA.md`；关闭时间 2026-12-27T19:50:29.121Z
| `A-118` | concurrency/存储整包覆盖与同步调度 | showAiResult 在 withRlLock 之外整表读改写 readlater 写回 aiSummary（并发写覆盖窗口），且写后漏调 scheduleAutoSync | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-118` | architecture/Docker 构建与交付面 | Docker 运行层注释称原生绑定完整复制，实际重跑联网 npm ci（slim 无编译链兜底）；镜像未装 Chromium，SPA 渲染救援在官方容器中恒不可用 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-118` | 运行配置密钥明文落库 | app_config 明文存 aiUpstream.key 与 smtp.pass | 批次 BATCH-S-INT；确认方：confirm-sA；证据：`docs/reviews/2026-12-27/confirm-sA.md`；关闭时间 2026-12-27T19:50:29.121Z
| `A-119` | concurrency/加密主密钥竞态 | 加密主密钥首次生成拆成 readonly get 与独立 readwrite put 两个事务，并发上下文互相 put 覆盖密钥使已加密凭据信封永久不可解 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.243Z
| `P-119` | architecture/验收基线与路径治理 | 验收标准 v4.16 与现行 v5 承诺/实现多处冲突；GIT-VERSIONING/PLAYBOOK 的根 `_tpir` 约定与 Chrome 根 `_` 拒载冲突；SOP 引用不存在的 §10.3 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-119` | 正式生产 HTTPS 未强校验 | 正式生产未强制非回环 Origin 与 BaseURL 为 HTTPS | 批次 BATCH-S-INT；确认方：confirm-sA；证据：`docs/reviews/2026-12-27/confirm-sA.md`；关闭时间 2026-12-27T19:50:29.121Z
| `A-120` | concurrency/设备数权益执行 | 设备活跃数统计未过滤已过期会话导致合法用户被误拒登录，“活跃设备”显示虚高；session.create.before 检查与建会话非原子可并发超配 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `P-120` | maintainability/死代码清理 | 4 个无任何生产者的消息 handler 与一批经全仓（含 .ps1/属性调用）检索零引用的死导出函数残留 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-120` | 空体写请求 CSRF 纵深 | 空体 POST 免 Content-Type 豁免面过宽且 DELETE 未检查 | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.307Z
| `A-121` | concurrency/数据删除与墓碑原子性 | 回收站超龄自动清理把 IDB 删除事务失败当成功（仍写墓碑并虚报 purged 数），墓碑 map 无锁读改写互丢更新，与清理/还原非原子 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `P-121` | style/开发脚本与注释卫生 | 开发脚本/注释卫生包：client-core 头注释与孤儿同步脚本自相矛盾、一次性探针散落顶层带失效路径和本地口令、走查脚本硬编码 outbox 路径 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-121` | 设置与合并多轨 | LEGACY_TOP_KEYS 活双轨、FALLBACK_LIST_MERGE 副本与 RL 合并未单源 | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.307Z
| `A-122` | concurrency/ID 生成与静默覆盖 | nextListId 用 Date.now()*1000 + 计数取模 1000：跨上下文同毫秒同序号必碰撞，单上下文同毫秒第 1000 次起回绕重复，写入 put 静默覆盖清单 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `P-122` | correctness/监控指标口径 | health 字段 sse.connections 经 SseHub.size 返回的是去重会话数（#bySession.size）而非实际 SSE 连接数，同用户多连接时严重低估 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.245Z
| `N-122` | 移动触控热区不足 | 移动端多处可点目标小于 WCAG 2.5.8 24px 底线、主控件偏小 | 批次 BATCH-S-INT；确认方：confirm-sC；证据：`docs/reviews/2026-12-27/confirm-sC.md`；关闭时间 2026-12-27T19:56:23.449Z
| `A-123` | correctness/配置价格补丁语义 | 运行时价格补丁把未提交的 month/year 写成 0（0 非空在后续合并覆盖现有价），可能把付费年价/月价清零 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `N-123` | 移动排版网格失衡 | 顶栏链接零间距粘连、卡片删除按钮孤行掉落、chips 竖排两字 | 批次 BATCH-S-INT；确认方：confirm-sC；证据：`docs/reviews/2026-12-27/confirm-sC.md`；关闭时间 2026-12-27T19:56:23.449Z
| `A-124` | correctness/退款与订阅权益状态机 | 管理台退款登记只把 paid 订单改成 closed 而不回收/重算订阅权益，退款后用户继续享受完整套餐；订单 closed 语义混用且审计动作归类错误 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `U-124` | correctness/支付回跳路由死链 | 整改期交叉发现（WP8 提出、主控核实）：Hyperswitch 支付 return_url 指向已下线 /status?pay=... 致付款回跳 404 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.526Z
| `N-124` | Web CSS 选择器与死规则 | web/app CSS 缺逗号后代链误写与同级 hidden 死规则 | 批次 BATCH-S-INT；确认方：confirm-sC；证据：`docs/reviews/2026-12-27/confirm-sC.md`；关闭时间 2026-12-27T19:56:23.449Z
| `A-125` | security/SSRF 纵深防御 | 抓取 SSRF 纵深缺口：仅查 hostname 字符串未校验 DNS 解析后的真实 IP（文档自认 DNS rebinding 面），自动跟随 302 只查最终 res.url 漏中间内网跳 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `N-125` | 助手抽屉遮罩与互斥 | 移动会话抽屉无遮罩点击外部收起与左右抽屉互斥 | 批次 BATCH-S-INT；确认方：confirm-sC；证据：`docs/reviews/2026-12-27/confirm-sC.md`；关闭时间 2026-12-27T19:56:23.449Z
| `A-126` | security/渲染进程隔离 | 服务端无头 Chrome 渲染不可信网页固定带 --no-sandbox，Docker 镜像无 USER 指令默认 root 运行，浏览器利用面直达容器 root | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `A-127` | performance/concurrency SSE 自维持同步环 | 快照同内容去重不增版本但路由仍无条件广播 change，客户端不记版本且收到通知后跑双向 accountSync（含 push），形成自维持 pull→push→change 循环 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `N-127` | 下线资产与评审探针残留 | web/status 静态残留可访问；6 个 wp 探针混入 server/scripts 且写 .git 固定端口 | 批次 BATCH-S-INT；确认方：confirm-sA；证据：`docs/reviews/2026-12-27/confirm-sA.md`；关闭时间 2026-12-27T19:50:29.121Z
| `A-128` | correctness/SW 消息装配与冗余监听 | 真实 SW 同时注册两个 onMessage（blob-glue 与 background 都处理 alive），blob-glue 对 data 缺省/非数组直接展开 o(...n) 抛 TypeError 丢响应，而测试只 import background 断言 listeners=1 假绿 | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `N-128` | AI 429 Retry-After 失真 | Retry-After 固定 3600 与零点重置 resetAt 不一致 | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.307Z
| `A-129` | concurrency/resources SPA 全局监听泄漏 | AI 助手工作区每次路由重入都在 document 上新增 3 个全局监听且永不解绑，离开 AI 页后仍每次滚动/点击做全文档 querySelectorAll | 批次 REREV-G3；确认方：confirm-1；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.244Z
| `N-129` | 配额跨午夜回滚日期错 | rollbackAiQuota 按回滚时刻日期而非预留日期减计数 | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.307Z
| `A-130` | maintainability/重复代码无同步门禁 | 代码高亮模块 js/highlight.js 与 server/src/web/app/hl.js 为 102 行逐字节手工双份，未纳入 sync-tokens/check-tokens 受控分发清单 | 批次 REREV-G3；确认方：confirm-2；证据：`docs/reviews/2026-12-26/closure-evidence.md`；关闭时间 2026-12-26T23:28:35.525Z
| `N-130` | MCP 不可达死代码 | 实验旗硬编码 false 下 mcpListTools/注入分支死代码残留 | 批次 BATCH-S-INT；确认方：confirm-sB；证据：`docs/reviews/2026-12-27/confirm-sB.md`；关闭时间 2026-12-27T19:50:30.307Z
| `N-131` | UI 细节与容量护栏 | assistant #auth 重复 class、aipage 本地消息无上限、Web confirm 原生弹窗 | 批次 BATCH-S-INT；确认方：confirm-sC；证据：`docs/reviews/2026-12-27/confirm-sC.md`；关闭时间 2026-12-27T19:56:23.449Z

- **代码缺陷关闭项**：本轮未修改业务代码，无代码缺陷进入关闭（修复后须凭 base 红/fixed 绿与回归证据移入此节，不原地删除）。
- **经核查排除的误报/非缺陷候选（关闭讨论，依据详见 `REPORT.md` §7.2）**：
  - [已排除] 支付 webhook 重序列化导致验签失败 —— server/src/index.ts 自定义 JSON parser 以 parseAs:'string' 先存 request.rawBody 再 JSON.parse，pay.ts 把 rawBody 传给 handleNotify 做 HMAC-SHA512；smoke 实测非规范空格体验签 200、重序列化体 401。
  - [已排除] manifest omnibox.keyword='11' 是乱码/脏数据 —— docs/使用说明.md:69 与权限用途说明:9 明确约定地址栏输入 `11` + 空格触发全库搜索，代码与手册一致。
  - [已排除] 隐私政策“官方 AI 不存正文”与 ai_usage_log 矛盾 —— server/src/db/schema.ts 的 ai_usage_log 只有 id/user_id/channel_id/model/at/status 无正文列；云端会话正文存 ai_sessions 属用户显式开启的 AI 会话云同步且已在隐私表披露。
  - [已排除] shared/ 与 server/src/web/shared/ 同名文件、tokens.css 双份是冗余脏副本 —— 由 tools/sync-tokens.mjs 明确分发并由 tools/check-tokens.mjs 逐字节校验；主控实跑 PASS，属受控生成副本非无管控重复。
  - [已排除] extractPageText 的 allowPrivate 参数可被外部请求体打开 SSRF 旁路 —— extract.ts:369 默认 false，用户面 /api/v2/ai/extract 不传此参，仅 render.ts 在 MOOX_RENDER_ALLOW_PRIVATE=1 本地测试逃生口使用。
  - [已排除（收窄）] ui.js 标准确认/输入弹窗在 Esc 下会被 AI 残留监听抢先关闭 —— ui.js:205-216,228 在捕获阶段 stopPropagation 并自行关闭；AIPage 的全局 keydown 是冒泡阶段，截不到标准 ui 弹窗（相关监听泄漏问题已在 aipage-listener-leak 单独成立）。
  - [已排除] 十进制/十六进制整数 IPv4（2130706433 / 0x7f000001）绕过客户端 isPrivateHost —— WHATWG new URL() 会把其规范化为 '127.0.0.1'，主控探针实测这两种写法均被拦截且 0 服务端命中；真正绕过形态是 localhost. 与 IPv4-mapped IPv6 十六进制。
  - [已排除] 阅读器 body.innerHTML=payload.html 与 prettyOrganize 是 XSS —— payload.html 来自 extractReadableHtml 白名单 tokenizer 重建（safeUrl 仅 http(s)、style 拦 url()/position、属性全转义）；prettyOrganize 对模型字段转义 & 与 <；renderMarkdown 先全转义再加白名单标签。
  - [已排除] putSession 容量检查与写库分离存在跨请求并发 TOCTOU 超卖 —— putSession 是同步函数（无 await 跨越检查到事务），better-sqlite3 同步执行在单进程事件循环内不会中途交错（性能全量拉正文问题单独成立）。
  - [已排除（主控自我核验纠错）] 订单接口 order.amount 单位混乱（分/元差 100 倍） —— payments.ts:407 orderView.amount = amountCents/100 与 amountCents 并列返回，account.js:567 显示 order.amount（元）一致；主控 off 探针摘要里标为 amount 的字段实际读取的是 JSON 中 amountCents 键，已核实排除。
  - [已排除] trash.purgeNow / sync.auto handler 是无人调用的死代码 —— trash.purgeNow 被 tests/e2e-b15-purge.ps1 与 tests/sw/messaging.mjs 调用（b15 基线实测通过）；sync.auto 有注释说明供诊断触发。真死 handler 见 dead-handlers-exports。
  - [已排除并精确限定] options.html 入口当前不可用导致设置页打不开 —— manifest.json options_ui 直接指向 moox.html#/options 且 ext-e2e E-08 实测 PASS；缺失的只是旧 options.html stub 兼容文件与文档名（列入文档包 P3）。
  - [已排除（主控已逐项归因）] 全部 7 个红 E2E 套件代表 7 块产品功能全坏 / 28 条失败全是产品 bug —— 主控用 pwsh 7 A/B 与 Playwright aria-label 点击证明 slow-api 与批量已读/加标签产品功能正常；但发布门禁本身确实失败且有未触达断言的覆盖空洞，已按测试门禁债 P1 与框架 P2 分开处理。
  - [已拆分界定] AI 上游返回 200 后中途断流用户配额不回滚（不考虑契约细化直接定产品 bug） —— 代码 ai-proxy.ts:399 明确写了中途断流不回滚的既定口径；真正无争议的代码 bug 是伪造 [DONE] 掐灭超时兜底（P2 成立），以及预响应头悬挂无超时永不回滚（P2 成立）；断流回滚与 CONTRACT 文本的字面冲突已给明确契约统一方案而不武断扣两次。
- `.audit` 内 `false_positive=7`、`stale=1` 共 8 条非活跃状态记录已按 append-only 保留（逐条说明见 `REPORT.md` §7.1），不计入活跃开放项。

## 4. 维护约定

- 遵循根目录 `AGENTS.md`：关闭条目移入「关闭记录」，每轮结束运行 `node tools/check-progress.mjs`。
- **现行 `check-progress.mjs` 门禁口径（P-112 重写后，替换下方旧 SKIP 说明）**：脚本只核对三方在库真源——本文件 §2/§3.1、`docs/reviews/2026-12-26/master-mapping.json` 与 `docs/context/state.json` 的 `state.items`；要求首评 64 个 master 主 ID 全部在册、open 与 closed 不交、总账 ID 集合与 `state.items` 完全相等（私塞幽灵 ID 或漏行都 FAIL）、`source_to_master` 无孤儿。**缺任一来源直接报错 `exit 1`，绝不 `SKIP` 空转**；`--allow-missing-sources` 仅供诊断绝不用于门禁。实测当前输出 4 条 `ASSERT ... PASS`、`checked_sources=3`、`SUMMARY missing=0`。
- 每轮提交若包含 `docs/context/` 或 `docs/PROGRESS.md`，必须将 `state.json`、`journal.jsonl`、`INDEX.md`、`nodes/**` 与 `docs/PROGRESS.md` **同套暂存提交**，保证 git 提交快照内 `journal_tip` 与 `journal.jsonl` 末行一致（否则物化快照里跑 `test:context-gate` 会 FAIL）。
- 下列首评时点收尾记录仅作历史溯源（当时 BASE `33e9540`）：旧硬编码外部来源曾 `SKIP`，当时 `check-esm` 扫 89 模块、`.audit` active=39——现已被上方 P-112 硬校验、现行 `check-esm` **96 模块**扫描与修复后新台账 `verify --strict`（active P0/P1/P2=0）取代；首评历史证据见 `docs/reviews/2026-12-26/REPORT.md` 第 10 节与 `docs/reviews/2026-12-26/evidence/final-gates.json`。
- S 阶段跟踪纪律（2026-12-27）：`item-add` 登记的新 ID `N-101`–`N-131`（除 `126`）与首评 `P-123` 都在 §2 机器表内受 `item-status` 状态机约束；改代码批次完成后只能先 `fixed_pending_review`，由非原修复者独立确认席回滚 BASE 变红与独立断言验证后才 `closed`（`closed_by` 为 `confirm-s*`）。`docs/remediation-plan.json` 属首评历史排批产物不再修改；本轮方案文件为 `docs/S1-S3整改可行性与批次方案.md`。
- 本轮（2026-12-27）审查与方案交付物索引：功能/架构核实与上线测试差距总报告 `docs/reviews/2026-12-27/01-功能架构核实与上线测试差距报告.md`（同目录附三席原始报告 `seat-pm.md`、`seat-dev.md`、`seat-mobile-qa.md` 逐字节归档）；移动端权威方案 `docs/移动端整体与UI方案.md`；Web/移动定位 `docs/product-web-mobile.md` 与 Capacitor M2 附件 `docs/移动端方案评估-Capacitor.md`。


## 5. 整改节点与上下文门禁记录（强制同步区）

> 本区由 `tools/check-context-gate.mjs` 自动维护同步块与 `ctx-review` 记录；不得手改同步块内容。上下文协议见 `docs/context/STRATEGY.md`。

<!-- CONTEXT-GATE-BEGIN -->
- 当前节点：`S-REMAIN` ｜ 阶段：s-remain-actions ｜ 状态：in_progress ｜ 标题：推进全部剩余项（40静态项/触控40px/embed/Docker实建/边界）与 GitHub Actions 全量测试及完成度评估
- 状态迁移序号 transition_seq = 133 ｜ 已完成策略回顾序号 reviewed_transition_seq = 133
- 上次 checkpoint：2026-12-28T07:46:18.395Z（原因：10 个修复组代码与新测试全部到齐，提交 CAND1 并推 remain-dev(fixed) 与 remain-base-red(base 证红) 两路 Actions；其后事件数 0）
- 下一步精确动作：提交本地 CAND1 后用 ghci_stage.py 推 remain-dev（全量 fixed）与 remain-base-red（product-ref=6e6fc2b 纯基线产品码 + overlay-ref=CAND1 新测试）；收 remain-early 与这两路 CI 结果修复失败项，随后非修复确认席验证关闭 45 项
- 开放阻塞：仅 P-123 人工真机/双设备签字 open（检查单 §3 全 [ ] 未代签）、外部资质与 Docker daemon/公网凭据环境边界；code-audit 40 条非阻断 P2/P3 已逐条入 remaining-items 排期，非当前收敛阻塞

| 节点 ID | 阶段 | 状态 | 关联遗留 ID | 摘要/证据 |
|---|---|---|---|---|
| `CTX-00` | context | completed | - | 无限上下文 v2 策略/索引/状态/哈希链日志/事实作废表/保护哈希落盘，接入 AGENTS.md 第5节与 test:all，负向门禁自测通过 |
| `PLAN-01` | plan | completed | - | 15 项方案修正 ADJ 落盘、63/63 项分配与 4 个 Wave 文件锁互斥机器校验通过、base worktree 与 artifact-base 已在改代码前冻结 |
| `BATCH-W1` | remediation-w1 | completed | `A-101` `A-104` `A-105` `P-104` `A-120` `A-123` `A-124` `P-122` `A-102` `A-107` `P-106` `U-110` `U-111` `A-103` `A-125` `A-126` `P-118` `P-108` `P-121` `A-119` `P-117` `A-115` `A-114` `A-122` | Wave 1 WP1/WP2/WP3 集成验收通过：主控重跑 tsc/build/ESM/tokens/i18n/0环/单测/smoke 453/0、三套探针全绿、test:ext 12/12；17 主项 fixed_pending_review，7 跨 WP 项 in_prog |
| `BATCH-W2` | remediation-w2 | completed | `A-113` `A-116` `A-117` `P-107` `A-127` `A-102` `A-114` `U-111` `A-110` `A-111` `A-112` `A-118` `P-109` `P-110` `A-106` `P-105` `A-128` `A-130` `A-121` `A-122` `A-108` `A-129` `U-103` `U-105` `U-106` `U-107` `U-110` `U-101` `U-108` | Wave 2 四路并行修复与主控集成验收通过（smoke 461/0、五套探针与 test:ext 全绿，仅 Wave 3 已知脚本契约债未修）；29 项新收口 fixed_pending_review（累计 48），接缝与测试脚本债已写入 Wave 3/4 简报 |
| `BATCH-W3` | remediation-w3 | completed | `P-101` `P-102` `P-103` `A-109` `P-111` `P-112` `P-113` `P-114` `P-115` `P-116` `P-119` `U-102` `U-104` `U-109` `A-107` | Wave 3 测试门禁与文档合规集成完成：主控亲跑 test:all rc=0(407.1s)、test:sw 7/7、assertions 30/30 无 SKIP、三源 check-progress missing=0、hygiene/version/tokens/cycle |
| `BATCH-W4` | remediation-w4 | completed | `U-110` `P-120` `U-124` | Wave 4 串行收尾完成：最后 3 项（U-110/P-120/U-124）全部修复并主控独立复跑门禁全绿；64 个软件主项 100% fixed_pending_review 待独立复评关闭 |
| `REREV-G3` | rereview | completed | `A-101` `P-101` `U-101` `A-102` `P-102` `U-102` `A-103` `P-103` `U-103` `A-104` `P-104` `U-104` `A-105` `P-105` `U-105` `A-106` `U-106` `P-106` `A-107` `U-107` `P-107` `A-108` `P-108` `U-108` `A-109` `P-109` `U-109` `A-110` `P-110` `U-110` `A-111` `P-111` `U-111` `A-112` `P-112` `A-113` `P-113` `A-114` `P-114` `A-115` `P-115` `A-116` `P-116` `A-117` `P-117` `A-118` `P-118` `A-119` `P-119` `A-120` `P-120` `A-121` `P-121` `A-122` `P-122` `A-123` `A-124` `U-124` `A-125` `A-126` `A-127` `A-128` `A-129` `A-130` | REREV-G3 双检复评收敛：64/64 软件项经非修复者确认 closed 并移入 ### 3.1（P-123 人工签字保留 open 不代签）；TPIR compute_dod=CONDITIONAL_PASS（asserted/degraded/shared），code- |
| `ARCH-DOC-MOB` | arch-docs-mobile | completed | - | 完成 ARCH-DOC-MOB：核实功能地图达成与架构局部腐化未坍塌/三维溢出；交付对齐 20 份文档与移动端权威方案；三席 subagent 审查+主控复核修正 C1-C7，登记未修复新发现 N-01..N-32 与 AC-MOB 验收项；产品代码零改动、scope_in 与  |
| `PLAN-S` | s-plan | completed | - | 完成 PLAN-S：确认 S 项口径为 S1/S2/S3 软件与工程项（排除外部资质），30 个可修复项 N-101..N-131（除 126）经 item-add 登记入总账，N-126 与 N-132 给出显式不改码技术论证，版本升至 4.19.5 check-version |
| `BATCH-S-A` | s-wave-a | completed | `N-101` `N-102` `N-103` `N-104` `N-105` `N-106` `N-107` `N-108` `N-109` `N-110` `N-112` `N-113` `N-117` `N-118` `N-119` `N-120` `N-121` `N-128` `N-129` `N-130` `N-131` | 完成 BATCH-S-A：三 worker 文件锁零重叠；18 个非跨 Wave 项集成测试全绿转 fixed_pending_review（单测25/25、smoke 481/0、boot 3/3、ext 12/12、b33 20/20、b39 53/53、b49 15/15） |
| `BATCH-S-B` | s-wave-b | completed | `N-102` `N-110` `N-111` `N-114` `N-115` `N-116` `N-122` `N-123` `N-124` `N-125` `N-127` `N-131` | 完成 BATCH-S-B：全部 30 个 S 修复项针对性测试与主控预检（tsc 0 错、单测 25/25、i18n/tokens/esm/cycles/blob/sw/version/progress 全 PASS）全绿，统一转 fixed_pending_review 待独立 |
| `REREV-S` | s-rereview | blocked | - | S 双检与完成度复核报告已产出：30 个 S 软件项仍 closed（总账 94/95，P-123 人工签字 open）；G3 单次全量 test:full 在 FIX_COMMIT c5da741 全绿（18/18 + e2e 26/26 flaky=0），但非修复确认席 co |
| `S-CONVERGE` | s-converge | completed | - | S-CONVERGE 收敛完成：BATCH-S-FIX2 非修复确认 F-01..04 与 CA-01..05 全 closed、前轮 3 F+4 CA partial 修正探针重确全 closed；FIX2(e51f17c) 全量 test:full rc=0(18/18,26 |
| `S-REMAIN` | s-remain-actions | in_progress | `A-201` `A-202` `A-203` `A-204` `A-205` `A-206` `A-207` `A-208` `A-209` `A-210` `A-211` `A-212` `A-213` `A-214` `A-215` `A-216` `A-217` `A-218` `A-219` `A-220` `A-221` `A-222` `A-223` `A-224` `A-225` `A-226` `A-227` `A-228` `A-229` `A-230` `A-231` `A-232` `A-233` `A-234` `A-235` `A-236` `A-237` `A-238` `A-239` `A-240` `U-201` `U-202` `A-241` `A-242` `P-201` | 推进全部剩余项（40静态项/触控40px/embed/Docker实建/边界）与 GitHub Actions 全量测试及完成度评估 |
<!-- CONTEXT-GATE-END -->

### 5.1 上下文策略回顾记录（每次状态迁移后必填，append-only）

- ctx-review:seq=3 [2026-12-26T01:30:06.769Z] 节点 CTX-00：完成 CTX-00 策略回顾：确认 INDEX 已自动重写且指向 PLAN-01 前置状态，journal 哈希链连续，PROGRESS 同步块已刷新，无后台遗留进程与开放阻塞；下一步启动 PLAN-01 评估全部 63+1 项方案可行性与 TPIR 批次约束。
- ctx-review:seq=4 [2026-12-26T01:30:07.789Z] 节点 PLAN-01：进入 PLAN-01 节点前已回顾 STRATEGY：当前无进行中的其他节点，产品代码仍零改动；要求本节点在修改任何产品代码前输出批次边界、B-10 合法映射（F-xx 到 R1-* 的原始 severity/consequence）、依赖顺序与冲突消解决策，落盘后再开始动代码。
- ctx-review:seq=5 [2026-12-26T01:40:50.857Z] 节点 PLAN-01：回顾 STRATEGY 与 PLAN-01 方案：确认 base 已在改代码前冻结且不被后续提交改变，15 项 ADJ（尤其非破坏 P-104、TS 声明、tsc/i18n 单文件锁）已写入各 WP 简报，63 项无遗漏无推迟；下一步先做基线治理提交再启动 BATCH-W1 并行修复。
- ctx-review:seq=6 [2026-12-26T01:41:24.570Z] 节点 BATCH-W1：已对照 STRATEGY §4 核对：PLAN-01 已闭环归档，当前唯一进行中节点为 BATCH-W1（WP1/WP2/WP3 文件锁互斥），base 在 work-base 与 artifact-base 不可变保留，子代理只写自身文件锁且只产出 wp-notes 报告与专属测试，由主控统一验收提交。提交包含全套上下文与总账文件。
- ctx-review:seq=7 [2026-12-26T02:10:48.460Z] 节点 BATCH-W1：WP1 交付后与 WP2/WP3 仍在并行运行，核对文件锁越界为 0、报告 JSON/MD 齐全后，仅将 WP1 八个完整主项（A-101/A-104/A-105/P-104/A-120/A-123/A-124/P-122）更新为 fixed_pending_review 并保留在总账 §2，未标 closed；WP2/WP3 文件锁未动，继续等待二者完成通知后统一做 BATCH-W1 集成门禁与接缝核对。
- ctx-review:seq=9 [2026-12-26T02:30:43.556Z] 节点 BATCH-W1：核对 WP3 交付报告与文件锁（仅 util.js 第3行注释与 WP2 头注释协同修改已确认双方内容并存无丢失）后，将 WP3 三个完整主项标 fixed_pending_review，跨 WP 未完成子项标 in_progress，接缝已追加进 WP5/WP6/WP7 简报文件。当前仍待 WP2 完成后统一集成验收 BATCH-W1。
- ctx-review:seq=13 [2026-12-26T03:08:51.944Z] 节点 BATCH-W1：回顾 STRATEGY §4.5 与 Wave 1 证据：17 项只标 fixed_pending_review 未由修复者或主控自审关闭，7 项跨 Wave 接缝标 in_progress 且已写入目标 WP 简报；进度表 §2 集合与 state.items 一致。下一步先提交 Wave 1 本地代码 commit 保持工作区干净，再开 BATCH-W2 并行派发 Wave 2 的 WP4/WP4B/WP5/WP6。
- ctx-review:seq=14 [2026-12-26T03:09:24.030Z] 节点 BATCH-W2：进入 BATCH-W2 前已回顾 STRATEGY 与上下文状态：BATCH-W1 已归档且提交，工作区干净；Wave 2 四个 WP 文件锁经精确路径互斥校验无冲突，Wave 1 接口接缝（account-access、clientRequestId 透传、aiCloudPush ok 守卫、ai-stream interrupted 部分文本、pending 403 口径、api() 返回形状）均已写入各 WP 简报。子代理不碰总账与上下文文件，由主控统一验收。
- ctx-review:seq=15 [2026-12-26T05:08:59.819Z] 节点 BATCH-W2：收到 WP4 交付后核对文件锁零越界、红绿与 smoke/接缝证据齐全，仅将 WP4 五个完整主项标 fixed_pending_review，跨 WP 的 A-102/A-114/U-111 继续保持 in_progress 等 WP4B/WP6 收口。INDEX 与总账同步正常，WP4B/WP5/WP6 三个子代理仍在运行，不打扰其文件。
- ctx-review:seq=16 [2026-12-26T05:10:37.807Z] 节点 BATCH-W2：核对 WP5 报告与文件锁零越界（17 个文件均在清单内，4 个新建文件已提前登记锁）后，将 WP5 完成的 12 个主项（含与 WP3 拼接完成的 A-122）标 fixed_pending_review，未标 closed；等待 WP4B 与 WP6 完成通知后统一做 Wave 2 集成门禁、接缝验证与提交。
- ctx-review:seq=18 [2026-12-26T05:11:12.747Z] 节点 BATCH-W2：核对 WP6 交付（10 个改动文件全在清单或已预授权新建项内）与跨 WP 子项拼合后，将 WP6 六个主项与三个已全部收口的跨 WP 项标 fixed_pending_review，U-110 保持 in_progress 待 Wave 4 TODO 清理。当前仅剩 WP4B 子代理运行中，等其通知后统一跑 Wave 2 集成门禁与接缝验收。
- ctx-review:seq=21 [2026-12-26T05:33:01.447Z] 节点 BATCH-W2：回顾 STRATEGY：BATCH-W2 节点证据与节点档案已落盘，48 项 fixed_pending_review 全部保留在总账 §2 待独立确认（items_closed 仍为 0 符合纪律）；剩余 Wave 3/4 项边界清晰且简报已补齐接缝与预扫描清单。下一步先提交 Wave 2 代码与完整上下文快照为干净 commit，随后开启 BATCH-W3 并行派 WP7（测试门禁）与 WP8（纯文档）。
- ctx-review:seq=22 [2026-12-26T05:33:13.050Z] 节点 BATCH-W3：回顾 STRATEGY 与当前状态：BATCH-W2 已闭环归档并本地提交，当前无进行中子代理（WP1–WP6 均已 completed/idle）。Wave 3 两个 WP 文件类型严格分开（WP7 脚本/测试/manifest/package/指定治理 md；WP8 纯文档 md 与 options.html/env 样例，禁碰 manifest/package/AGENTS/发布检查单/GIT-VERSIONING）。下一轮由 WP7 在锁定文件内改版本 4.19.4 与门禁脚本，WP8 写一致版本号 4.19.4 到权限用途说明等文档。
- ctx-review:seq=24 [2026-12-26T06:07:59.608Z] 节点 BATCH-W3：核对 WP8 交付与锁边界后，将 U-102（手册备份承诺已诚实化）与 U-104（unlimitedStorage 权限披露与版本已同步）标 fixed_pending_review，U-109/P-119 跨 WP 项标 in_progress 待 WP7 完成后统一合并；WP8 交叉发现的支付回跳 /status 死链已纳入 Wave 4 修复清单与锁。当前只剩 WP7 子代理在运行（正在修测试门禁），继续等待其完成通知后做 Wave 3 集成验收。
- ctx-review:seq=26 [2026-12-26T10:15:03.218Z] 节点 BATCH-W3：回顾 STRATEGY 与 Wave 3 证据：先登记交叉新发现 U-124 入正式总账不藏 notes，再将已齐活并实测通过的 13 个 Wave 3 项标 fixed_pending_review（仍留 §2 待独立确认，未关闭）。门禁脚本 item-add 与 ID 正则为 [A-Z]+-三位数 已同步，待下步跑默认门禁验证集合一致性。
- ctx-review:seq=29 [2026-12-26T10:29:30.116Z] 节点 BATCH-W3：回顾 STRATEGY 核对当前台账：61 个软件项 fixed_pending_review 仍在总账 §2 待独立确认（items_closed=0），U-110/P-120/U-124 已标 in_progress 并纳入精确 WP9 简报与排他文件锁；P-123 流程项独立追踪。Wave 3 证据与主控 test:all 日志路径齐全，下一步提交 Wave 3 干净 commit 并开启 BATCH-W4 派 1 个串行修复代理 WP9。
- ctx-review:seq=30 [2026-12-26T10:29:38.101Z] 节点 BATCH-W4：回顾 STRATEGY：BATCH-W3 已闭环归档并本地提交，工作区干净；当前只剩 BATCH-W4 一个串行节点修复最后 3 个软件主项（U-110/P-120/U-124），WP9 简报已含精确行号、auth.ts/menus 注释已完成防重复说明、支付 return_url 行 208 细节与回归要求。下一步派 WP9 单代理串行执行并收回验收。
- ctx-review:seq=32 [2026-12-26T11:25:08.293Z] 节点 BATCH-W4：回顾 STRATEGY 与全量治理状态：64 个软件主项全部处于 fixed_pending_review 并在总账 §2 保留待独立确认（按 TPIR 修复者不能自行关闭规则，state closed 数仍为 0）；节点档案与预冻结证据齐。下一步开启 REREV-G3 节点并提交干净 AFTER 快照用于冻结批次材料，之后所有复评席位在各自隔离 work 目录执行。
- ctx-review:seq=33 [2026-12-26T11:25:25.699Z] 节点 REREV-G3：进入 REREV-G3 前已核对上下文门禁 PASS、Wave 1–4 全部本地提交、无运行中的子代理。即将提交干净 AFTER 快照（同时包含已 PASS 的上下文 state 与 journal，保证 work-fixed 内 test:context-gate 通过），随后冻结复评材料且复评期不再边评边改代码（若确认席发现问题按 §7.4 聚焦修复并更新 fixed/delta）。
- ctx-review:seq=35 [2026-12-26T23:28:35.840Z] 节点 REREV-G3：已回顾 docs/context/STRATEGY.md 无限上下文门禁规则并核对 docs/PROGRESS.md：64 个软件主项均由非修复者独立确认席 confirm-1/confirm-2 在报告首段裁决 closed 且解析零异常后移入 ### 3.1，closed_by 分别为 confirm-1/confirm-2，证据指向已生成且将随提交入库的 closure-evidence.md（保证归档 work 内同样存在）。流程项 P-123 非软件缺陷项，保留在 §2 待真实人工签字不代签。INDEX 与 journal 已由门禁同步，下一步核对 context-gate 与 check-progress 全绿。
- ctx-review:seq=36 [2026-12-26T23:30:42.540Z] 节点 REREV-G3：已对照 STRATEGY.md §1-§5 逐条回顾：INDEX 的 Handoff 与下一步已由门禁刷新且指向后续人工发布动作，压缩后仅凭磁盘可恢复；facts.md 已补齐扩展干净目录、git LF/CRLF 与沙箱 junction/ trash shim 事实且旧主仓根加载说法已标注时点限定；当前无遗留后台测试或子代理进程；AFTER5 commit、确认席报告、双检报告、closure-evidence 与 AFTER5 原始备份证据路径均已落盘；64 软件项 closed_by 均为非修复者确认席，P-123 因不伪造人工签字保留 open 留在 PROGRESS §2 与 state.items 同步一致。
- ctx-review:seq=37 [2026-12-27T06:01:38.849Z] 节点 ARCH-DOC-MOB：已对照 STRATEGY.md §1-§5 完成新节点 ARCH-DOC-MOB 开始前的策略回顾：上一节点 REREV-G3 已 completed 且基线 tag baseline-v4.19.4 在本地未 push，旧 Handoff 中提交与打 tag 动作已完成，现 begin-node 后 INDEX 下一步已改为多视角审查与文档对齐路径；无遗留后台测试进程；本轮纯文档整理与方案审查不改产品代码，64 个已关闭项与 P-123 open 边界保持不动，受保护首评文件不碰。
- ctx-review:seq=38 [2026-12-27T14:03:12.076Z] 节点 ARCH-DOC-MOB：已回顾 STRATEGY 与节点档案：确认 ARCH-DOC-MOB 为纯文档与上下文审查节点，未改产品代码、296 个 scope_in 相对 AFTER5 字节不变、受保护哈希未动；INDEX、nodes/ARCH-DOC-MOB.md、facts.md 与 PROGRESS 人工区已同步；N-01..N-32 新发现如实标未修复且未混入 state.items 幽灵项，P-123 保留 open 未代签，下一节点由产品负责人拍板后正规 begin-node 启动。
- ctx-review:seq=39 [2026-12-27T14:22:17.853Z] 节点 PLAN-S：已回顾 STRATEGY 与 AGENTS：用户选 S1-A 并授权自行推进所有 S 台阶（S1/S2/S3 软件与工程项，排除外部资质，P-123 人工签字不代签）。PLAN-S 已开启，INDEX 指向方案与基线冻结；旧基线 work-base 保留不动，新冻结目录用 artifacts/tpir/round-01/re-review/BATCH-S-ALL/。下一步写方案并登记 30 项可修复 N-1xx。
- ctx-review:seq=49 [2026-12-27T14:25:27.027Z] 节点 PLAN-S：PLAN-S 分批登记 S 阶段修复项进度：已登记第 1 至第 10 个 N-1xx 项到 state.items 并同步 PROGRESS §2（open 状态），保留未加台账的 N-126 与 N-132 走显式技术论证决策，P-123 保持人工 open。
- ctx-review:seq=59 [2026-12-27T14:25:31.075Z] 节点 PLAN-S：PLAN-S 分批登记 S 阶段修复项进度：已登记第 1 至第 20 个 N-1xx 项到 state.items 并同步 PROGRESS §2（open 状态），保留未加台账的 N-126 与 N-132 走显式技术论证决策，P-123 保持人工 open。
- ctx-review:seq=69 [2026-12-27T14:25:35.447Z] 节点 PLAN-S：PLAN-S 分批登记 S 阶段修复项进度：已登记第 1 至第 30 个 N-1xx 项到 state.items 并同步 PROGRESS §2（open 状态），保留未加台账的 N-126 与 N-132 走显式技术论证决策，P-123 保持人工 open。
- ctx-review:seq=70 [2026-12-27T14:26:09.063Z] 节点 PLAN-S：PLAN-S 完成归档前已回顾 STRATEGY：INDEX/nodes/PLAN-S.md 将固化；30 个 N-1xx 为 open 未修项由后续 Wave S-A/S-B 修复，不在 PLAN-S 冒充 fixed；扩展 4.19.5 与 check-version 一致；下一步先本地提交 BASE-S 并在改业务代码前完成 worktree 与 artifact-base 纯 LF 冻结。
- ctx-review:seq=72 [2026-12-27T14:27:23.193Z] 节点 BATCH-S-A：已对照 STRATEGY 与 PLAN-S 档案进入 BATCH-S-A：BASE-S=b769ea5 已提前冻结 work-base 与 563 文件纯 LF artifact-base；21 个 S-A 参与项标 in_progress（其中 N-102/N-110/N-131 为跨 Wave 项，S-A 半段完成后仍保持 in_progress 待 S-B 齐套再 fixed_pending_review）；9 个纯 S-B 项保持 open；三 worker 文件锁互斥，禁改 context/PROGRESS/tools 与共享工作树 git 状态。
- ctx-review:seq=74 [2026-12-27T15:42:40.607Z] 节点 BATCH-S-A：已回顾 STRATEGY 并核对台账：BATCH-S-A 归档完成，18 项已 fixed_pending_review（仅修复者侧证据，未冒充独立 closed），N-102/N-110/N-131 保持 in_progress，P-123 保持人工 open，其余 9 个 S-B 项保持 open；扩展版本 4.19.5 未变；S-A 代码与上下文同套提交，下一步立即启动 BATCH-S-B。
- ctx-review:seq=77 [2026-12-27T15:44:50.745Z] 节点 BATCH-S-B：已回顾 STRATEGY 进入 BATCH-S-B：S-A 已提交 dd5628a（18 项 fixed_pending_review 待独立确认），本节点接管 9 个 S-B 专属 open 项转 in_progress 及 3 个跨 Wave 在途项（N-102/N-110/N-131，S-A 半段证据已记到 evidence）；P-123 仍人工 open 未碰。三 worker 文件锁零交集（根 app.css 与 app/app.js 只归 sb-web-app，assistant/login/account 只归 sb-web-pages，tests/package.json/run-test-all 只归 sb-testops）。
- ctx-review:seq=79 [2026-12-27T17:35:04.071Z] 节点 BATCH-S-B：已回顾 STRATEGY 核对总账：30 个 N-1xx 全部 fixed_pending_review（仍为修复者证据未 closed，待非修复者独立确认），首评 64 项 closed 未动，P-123 保持人工 open 未代签；INDEX 与 BATCH-S-B.md 归档一致，上下文与 S-B 代码同套原子提交；下一步在该候选 fixed commit 干净主仓执行单次完整 test:full 并回填证据 §6。
- ctx-review:seq=80 [2026-12-27T19:09:18.060Z] 节点 REREV-S：REREV-S 启动已回顾 STRATEGY：FIXED_S_FINAL=89efb5c 单次完整 test:full 全链 rc=0 已实测并留证，final-fixed 纯 LF 快照已物化；确认席必须是未参与本轮代码实现的独立 subagent、不得自审，P-123 继续保持人工 open；Playbook 双检产物全部写入新目录不碰 protected-hashes 17 文件。
- ctx-review:seq=82 [2026-12-27T19:50:30.596Z] 节点 REREV-S：已核验非原修复者独立确认席 confirm-sA（9 项）与 confirm-sB（11 项）的机器 verdicts 与报告裁决表完全一致且全部 closed，均附自写独立断言 FIXED 全绿与 BASE-S 回滚变红反证日志，证据与报告已入库到 docs/reviews/2026-12-27/ 下。已将这 20 个 N-1xx 项正式 closed（closed_by 分别为 confirm-sA / confirm-sB），C 组 10 项待 confirm-sC 交付后单独核验，P-123 保持人工 open。
- ctx-review:seq=83 [2026-12-27T19:56:23.972Z] 节点 REREV-S：已核验非原修复者独立确认席 confirm-sC 的机器 verdicts 与报告裁决表完全一致且 10 项全部 closed（62 条自写断言 FIXED 全过、BASE 10/10 变红，含 75 处 <24px 违规修复后清零等实测），证据/截图/独立脚本均已入库到 docs/reviews/2026-12-27/。C 组 10 项正式 closed；至此 30 个 S 修复项 N-101..N-131（除 126）全部由三席非修复者独立关闭，总账 94/95 closed，仅 P-123 人工签字项保持 open。已回顾 STRATEGY：接下来按 Playbook 在 FIXED_S_FINAL=89efb5c 绑定快照在新目录执行 code-audit 与 TPIR 双检（盲席不读 .audit），若双检报出 P0/P1 必须修复重验后重冻快照。
- ctx-review:seq=83 [2026-12-27T20:04:14.639Z] 节点 REREV-S：已回顾 STRATEGY 与 INDEX：确认 30 个 N-1xx 全部非修复者 closed、P-123 人工项保持 open；双检绑定 FIXED_S_FINAL=89efb5c 产品字节未变的 503 文件快照，台账放 artifacts/tpir 已忽略子目录避免污染 git status；修正 INDEX 旧 next_action 中 artifacts/review-s 路径为 s-dual-check/repo 与 --out 外置台账，保持 TPIR 盲席与静态线物理隔离。
- ctx-review:seq=83 [2026-12-27T21:32:16.511Z] 节点 REREV-S：已回顾 STRATEGY 与 facts：30 个 S 项与非修复确认已闭环，P-123 保持 open 未代签；双检绑定 882dc5d 的 338 文件纯 LF 快照，code-audit 基线 verify --strict 已过，TPIR 首波 A/B/C 共 10 条 finding 全部准入且经主控独立脚本复核确认，当前仅等 D 与干跑完成后进入同一 G3 批次集中修复并两边同 commit 复验；sealed 已按时开封并记录哈希。
- ctx-review:seq=83 [2026-12-27T22:38:11.452Z] 节点 REREV-S：已对照上下文策略回顾：D与G2/G3均已完成、单次test:full在c5da741全绿且前后git状态为空已落盘，fixed L1台账44文件verify strict通过；确认席改由新会话general-purpose-1以代号confirm-s-rerev独立实测，TPIR遥测max_minutes=180硬截止07:21:45优先保证官方门禁按真实结果先结项再写06与打tag
- ctx-review:seq=84 [2026-12-27T23:27:46.894Z] 节点 REREV-S：已对照 STRATEGY 与总账核对：确认 G3 独立席 F-05/F-08/F-10 partial 不可由主控改判 closed，TPIR final_dod=FAIL 与官方门禁 ok:true 口径区分清楚；30 个 N 项 closed 不动、P-123 保持 open 与发布检查单 §3 全 [ ] 未动；baseline-v4.19.5 暂缓至新批次非修复确认全收敛后再打，故节点按 blocked 记录并更新恢复下一步。
- ctx-review:seq=85 [2026-12-28T02:12:39.859Z] 节点 S-CONVERGE：已对照 STRATEGY 核对状态：上一节点 REREV-S 因 TPIR G3 三项 partial 判 FAIL 按 blocked 如实归档在 8973304，现用户明确指令「继续」授权开启独立新预算批次 S-CONVERGE；保持 P-123 open 与发布检查单 §3 全 [ ]，不改上一轮 telemetry/arbitration 历史，新产品码改动全部在进入新批唯一全量回归前完成。
- ctx-review:seq=86 [2026-12-28T05:18:17.527Z] 节点 S-CONVERGE：已回顾 STRATEGY 与总账：节点 S-CONVERGE 按 completed 归档并写入 docs/context/nodes/S-CONVERGE.md，INDEX 与 PROGRESS 门禁块同步；TPIR CP 为独立性上限而非 PASS，code-audit verify --strict 独立并列；P-123 保持 open 与发布检查单 §3 全 [ ] 未代签，上一轮 FAIL 历史未改。
- ctx-review:seq=87 [2026-12-28T05:18:19.649Z] 节点 S-CONVERGE：已再次核对 STRATEGY 与状态迁移：S-CONVERGE completed 后阶段更新为 s-converge-completed，blockers 与 next_action 已据实去掉旧双检 FAIL 未收敛表述、保留 P-123 人工与外部资质边界；总账 94/95 closed（仅 P-123 open），保护哈希与未 push 纪律不变。
- ctx-review:seq=88 [2026-12-28T06:44:20.240Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-201（来源 L1:c4c308:f4f26a，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=89 [2026-12-28T06:44:22.034Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-202（来源 L1:4a9937:da9d5d，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=90 [2026-12-28T06:44:23.163Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-203（来源 L1:4e63e8:043112，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=91 [2026-12-28T06:44:24.732Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-204（来源 L1:7a703e:10e5ca，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=92 [2026-12-28T06:44:26.379Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-205（来源 L1:e8c33d:89d5c1，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=93 [2026-12-28T06:44:27.661Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-206（来源 L1:7a6a2c:55665b，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=94 [2026-12-28T06:44:29.046Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-207（来源 L1:3f95b2:e6e12b，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=95 [2026-12-28T06:44:33.292Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-208（来源 L1:3f95b2:aef682，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=96 [2026-12-28T06:44:34.422Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-209（来源 L1:364828:330801，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=97 [2026-12-28T06:44:35.578Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-210（来源 L1:c73a0a:a78a05，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=98 [2026-12-28T06:44:37.588Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-211（来源 L1:23e133:c9078b，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=99 [2026-12-28T06:44:38.779Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-212（来源 LOG001:c4c308:2b3073，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=100 [2026-12-28T06:44:40.310Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-213（来源 L1:c4c308:2ae6cb，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=101 [2026-12-28T06:44:41.433Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-214（来源 LOG001:4a9937:34a50e，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=102 [2026-12-28T06:44:42.704Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-215（来源 LOG001:06e89d:f06d83，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=103 [2026-12-28T06:44:43.912Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-216（来源 L1:dbdfce:aedcd7，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=104 [2026-12-28T06:45:54.975Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-217（来源 L1:510197:80e497，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=105 [2026-12-28T06:45:56.419Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-218（来源 L1:2ef36e:ac5d6a，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=106 [2026-12-28T06:45:57.812Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-219（来源 L1:2346b3:1eebf7，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=107 [2026-12-28T06:45:59.238Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-220（来源 MNT001:98a57a:6f12fb，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=108 [2026-12-28T06:46:01.151Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-221（来源 LOG001:7a703e:524cca，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=109 [2026-12-28T06:46:02.786Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-222（来源 LOG001:7a703e:4cf1a1，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=110 [2026-12-28T06:46:04.287Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-223（来源 LOG001:7a703e:d865b1，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=111 [2026-12-28T06:46:05.735Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-224（来源 LOG001:7a703e:c7b7ce，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=112 [2026-12-28T06:46:07.271Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-225（来源 LOG001:7a703e:4a1a3d，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=113 [2026-12-28T06:46:09.265Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-226（来源 LOG001:7a703e:84f75e，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=114 [2026-12-28T06:46:10.683Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-227（来源 LOG001:7a703e:c7b7ce~2，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=115 [2026-12-28T06:46:12.350Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-228（来源 LOG001:7a703e:a79f90，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=116 [2026-12-28T06:46:14.385Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-229（来源 MNT001:e8c33d:1e7076，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=117 [2026-12-28T06:46:16.071Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-230（来源 MNT001:e8c33d:7dac75，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=118 [2026-12-28T06:46:17.979Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-231（来源 L1:7a6a2c:86bf60，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=119 [2026-12-28T06:46:20.361Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-232（来源 L1:0eb9dc:85ba5d，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=120 [2026-12-28T06:46:22.432Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-233（来源 L1:e2a1e8:12f86e，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=121 [2026-12-28T06:46:24.590Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-234（来源 L1:e2a1e8:aef682，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=122 [2026-12-28T06:46:26.269Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-235（来源 L1:4e1dfa:70eece，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=123 [2026-12-28T06:46:28.107Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-236（来源 L1:12ac8f:4ecd82，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=124 [2026-12-28T06:46:30.806Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-237（来源 L1:12ac8f:a11da4，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=125 [2026-12-28T06:46:32.169Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-238（来源 L1:9cc48e:e63c24，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=126 [2026-12-28T06:46:34.174Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-239（来源 LOG001:b1b4e3:fb714b，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=127 [2026-12-28T06:46:36.905Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-240（来源 LOG001:b1b4e3:9762e0，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=128 [2026-12-28T06:46:38.383Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 U-201（来源 AC-MOB-8，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=129 [2026-12-28T06:46:41.376Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 U-202（来源 OBS-EMBED-CLS，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=130 [2026-12-28T06:46:42.929Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-241（来源 RESID-MULTITAB-COOKIE，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=131 [2026-12-28T06:46:44.754Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 A-242（来源 ENV-DOCKER-DAEMON，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=132 [2026-12-28T06:46:45.995Z] 节点 S-CONVERGE：已核对 STRATEGY 与唯一总账：按用户推进全部剩余项指令经门禁 item-add 登记 P-201（来源 OBS-MANUAL-SHORTPATH，base 已冻结于 6e6fc2b 与 ghci/base-remain），下一步完成 S-REMAIN 节点开启并统一派单修复。
- ctx-review:seq=133 [2026-12-28T06:46:47.888Z] 节点 S-REMAIN：已对照 STRATEGY 完成 S-REMAIN 节点开启与 45 个剩余项登记回顾：base 冻结于 6e6fc2b808d721f8ca2c5f7ca83015f6903edd29（worktree D:/tmp/moox-s-remain-base、artifact-base 物化 338 文件、ghci/base-remain 远端分支）；INDEX next_action 已写明下一步并行修复与 Actions 测试路径；本地 baseline-v4.19.4/v4.19.5 与 origin 保持不动。
