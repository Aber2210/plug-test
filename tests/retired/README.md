# 已退役 E2E 套件

| 套件 | 退役日期 | 原因 |
| --- | --- | --- |
| `e2e-b37-aiadmin.ps1` | 2026-11-02 | 核心断言对象「Provider 直连域」（aiProviderList/aiProviderActive 多供应商直连调用链 + options 预设添加 Provider）已在 v4.17 删除，v5 起 AI 一律走服务端代理（`common.js getActiveAi` 恒返回 `server + /api/v2/ai`，`provider: null` 写死），该域明确不回归；其余断言（技能条/会话面板/清单排序/登录按钮配色）已由 b29、b18/b22 等现役套件覆盖。v5 全量回归实测 1/6，退役前即为 v4.16 时代陈旧套件。 |
