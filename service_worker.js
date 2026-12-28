//! (c) 2023 Keptab. All rights reserved.
//! 本地修改（v4.13.1 P2-8）：默认设置落库改为「仅补写 storage 中缺失的键」（现位于 js/sw/blob-glue.js）。
// B-01（阶段 0）：原内联压缩 blob 已拆为两个 ES 模块，本文件只做装配。
//   js/sw/idb-lib.js   —— 零副作用：版本表 + idb promise 包装 + 升级函数
//   js/sw/blob-glue.js —— SW 业务胶水：默认值、安装/启动钩子（A-128：onMessage 单路由在 js/background.js）
// 导入顺序不变（先胶水、后 background），保证 onInstalled 监听在建库前注册。
import './js/sw/blob-glue.js';
import './js/background.js';
