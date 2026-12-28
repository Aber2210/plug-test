# Git 版本管理约定（2026-11-19 基线化）

## 版本轴

| 轴 | 载体 | 当前值 | 说明 |
|---|---|---|---|
| 扩展（主版本轴） | `manifest.json` 的 `version` | 4.19.5 | 用户可见版本；发布即改此值（一致性由 `node tools/check-version.mjs` 校验） |
| 服务端 | `server/package.json` 的 `version` | 5.0.0-s2 | 独立演进；`-sN` 后缀 = S 波次标记 |
| 评审/整改批次 | `artifacts/tpir/<批次>/`（gitignored 本地评审产物） | batch-01~03 | base/fixed/delta 固化，base=worktree 可复算；禁止在根长期留 `_tpir` |

## `_tpir` 与 Chrome 根目录 `_` 拒载规则

- Chrome 加载扩展会拒绝根目录任何非 `_locales`/`_metadata` 的 `_` 开头文件/目录（见 `tests/check-repo-hygiene.ps1` 与 `docs/发布检查单.md`）。
- 复评/评审批次优先直接建在 `artifacts/tpir/...` 下：`check_batch.py --round` 与 `validate_report.py --bundle` 均接受任意绝对路径，无需在根建 `_tpir`。
- 若上游 SOP 某步骤必须在仓库根 `_tpir` 临时运行：执行期间**不得加载主仓根扩展**，收尾立即把结果原子迁入 `artifacts/tpir/` 并删除根 `_tpir`，保证根 `_` 项只剩 `_locales`（或 `_metadata`）。
- TPIR 执行隔离与 DoD 唯一真值表的章节位置在上游 `references/PROMPTS.md` 的 `### 10.3 执行隔离与 DoD 唯一真值表`（`SKILL.md` 正文本身没有独立的 `### 10.3` 小节标题，`SKILL.md` 与 `check_telemetry.py` T-08 引用的是前者）。`docs/PLAYBOOK-code-audit-tpir.md` 为哈希锁死的外部 SOP 逐字节副本，不手改。

## tag 规范

- `baseline-v<扩展版本>`：干净基线标签。当前 tag 集合包含 `baseline-v4.18.7`、历史遗留 `pre-ui-group-v5.1`（非干净基线命名）、`baseline-v4.19.4`（2026-12-27 本地附注 tag，解引用 commit 为 `666eda4d24f3572f7505da92d7af4d0c3aabb2a5`，保持不动），以及本轮收敛后创建的 **`baseline-v4.19.5`**。`baseline-v4.19.5` 是收敛批次 `S-CONVERGE` 完成非修复四步确认（本批 F 与协同 CA 全 closed、前轮 partial 项修正探针重确全 closed）、TPIR `final_dod=CONDITIONAL_PASS`（独立性上限，非 PASS）、code-audit `verify --strict` 通过（P0/P1=0）与全量 `npm run test:full` 全绿（`SUMMARY test-all steps=18 passed=18 failed=0 retried=0 rc=0`；`e2e-all SUMMARY suites=26 passed=26 flaky=0 known_limited=0 failed=0 not_run=0`，`TEST_FULL_RC=0`）后，在**仅含 `docs/` 交付文档与上下文台账增量的最终交付 commit** 上打的本地附注 tag。为避免自指哈希悖论，不在该 commit 内写死 tag 解引用哈希；其解引用 commit（用 `git rev-parse baseline-v4.19.5^{commit}` 查询）与产品行为冻结提交 `FIX2_COMMIT = e51f17c0b032bd179c8fa3555b59b71aea9a3ffd` 的全部非 `docs/` 产品/测试文件及 `scope_in` 34 个文件字节 0 差异（338 个 G0 allowlist 中仅 `docs/GIT-VERSIONING.md` 本文件的 tag 说明更新，其余 337 个 allowlist 文件字节也 0 差异，`git diff` 全部在 `docs/`）。所有本地 tag 均**不 push `origin`**。
- `baseline-v4.19.4` **已经打好**（本地附注 tag，未 push `origin`）。行为验证冻结快照为 `batch-scope.json` 的 `fixed_commit` = **`AFTER5 = 48d383e6577a57a1f8f949800b13b3de4a4db501`**；tag 指向提交 `666eda4` 及其后的文档/上下文提交相对 `AFTER5` **只改文档与上下文台账**，与 `AFTER5` 的 296 个 `scope_in` 文件字节完全一致（`git diff 48d383e..HEAD -- <scope_in>` 为空）。首跑 `test:all` 冷启短路披露与回归终判见 `docs/reviews/2026-12-26/04-post-remediation-dual-check.md`（按文档发布口径为有条件通过/双检并列，不宣称 Docker 构建或人工 P-123 签字已完成）。
- `baseline-v4.19.5`：S1–S3 软件/工程整改与 Playbook 双检、完成度复核收尾后在最终交付 commit 打**本地附注 tag**（`git tag -a baseline-v4.19.5 -m ...`），同样只做本地标签、**不 push `origin`**，不覆盖既有 `baseline-v4.19.4`。
- **S-REMAIN 后续交付与既有 tag 不动声明（2026-12-28）**：S-CONVERGE 之后的 `S-REMAIN`（45 个剩余项全推进 + 24 项 L1 新发现修复与非修复确认）交付在本地分支 `s-remain` 上、位于 `baseline-v4.19.5` 之后的提交链（最终产品行为基线 `CAND7 = c9b646f009951620076aa3bb3d8729f8bac7fbea`，allowlist 产品字节与 `CAND6 a6021cc` 一致）。本地附注 tag **`baseline-v4.19.4`**（解引用 `666eda4d24f3572f7505da92d7af4d0c3aabb2a5`）与 **`baseline-v4.19.5`**（解引用 `6e6fc2b808d721f8ca2c5f7ca83015f6903edd29`）**均保持不动、未移动或重建，也未 push `origin`**，S-REMAIN 未另打新 tag。
- `release-v<扩展版本>`：对外发布点（打 tag 前跑 smoke + 两夹具）。

## 提交规范（现状约定化）

- `feat(scope): …` / `fix(scope): …` / `test(scope): …` / `docs(scope): …`——scope ∈ ext/server/shared。
- 评审整改类提交在 body 引用 F-ID/N-ID 与复评包路径。

## 仓库现状与建议

- **remote 现状（2026-12-27 实测复核，纠正旧文「master + tags 已 push」的现时误导）**：`origin` 指向本地 bare 仓库 `D:/Agent/.zcode/MMM/moox-remote.git`（2026-11-20 曾 push 过当时的 master/tags），但此后未再同步：当前 `origin/master` 为 `5124daca98f1cc13bb9554571215de1415af67ed`，本地 `master` 领先 `origin/master` **205** 个提交，`baseline-v4.19.4` 等新 tag 也**未 push**（按本阶段任务纪律只做本地提交、不 push `origin`）。如需异地备份或对外协作，须经授权显式推送；接入真远端（私有 git 服务）时：`git remote set-url origin <URL>` 后按授权执行 `git push` / 推送所需 tags。
- **CfT e2e 构建**：`.chromium-e2e/.cfte2e/chrome-win64/`（Chrome for Testing 158.0.8127.36，npmmirror 镜像下载）——扩展 e2e 专用（e2e 脚本 -Browser 参数传入），已入 .gitignore 不入库。
- 单分支 `master`：小步直推式开发（单人自托管项目可接受）；若引入协作再开分支策略。
- 工作区要求：提交前 `tsc --noEmit` + `npm run smoke`（server）绿。
