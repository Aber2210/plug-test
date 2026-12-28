// 主题预设（唯一来源，2026-11-29）
// 同时被两种方式加载：
//   1) moox.html 的经典 <script>（首帧前应用主题，避免闪烁）
//   2) ui.js 的模块 import（其余页面经模块图执行）
// 因此本文件不得出现 import/export 语法。
globalThis.MX_THEME_PRESETS = {
    midnight: { name: '深邃夜空', mode: 'dark', brand: 'linear-gradient(100deg,#7df9ff 0%,#5b8cff 45%,#c06bff 100%)', vars: {
      '--bg-1st': '#151823', '--bg-2nd': '#1d2130', '--bg-3rd': '#232838',
      '--border-1st': '#262c3d', '--border-2nd': '#333a50', '--border-3rd': '#4a5470',
      '--text-1st': '#ccd2e0', '--text-2nd': '#9aa3b8', '--text-3rd': '#767f95',
      '--link-1st': '#7aa5ff', '--link-2nd': '#a3c0ff', '--accent': '#6b9fff',
      '--bg-tree': 'rgba(107,159,255,.14)', '--shadow-1st': '#0a0d16' } },
    daylight: { name: '极昼', mode: 'light', brand: 'linear-gradient(100deg,#0e8fd9 0%,#2f6bff 50%,#7a3bff 100%)', vars: {
      '--bg-1st': '#f6f7fb', '--bg-2nd': '#ecedf3', '--bg-3rd': '#dfe2ea',
      '--border-1st': '#e3e6ee', '--border-2nd': '#d3d7e2', '--border-3rd': '#b9bfd0',
      '--text-1st': '#23283a', '--text-2nd': '#4d5468', '--text-3rd': '#8a90a4',
      '--link-1st': '#2f6bff', '--link-2nd': '#6c8fff', '--accent': '#2f6bff',
      '--bg-tree': 'rgba(47,107,255,.10)', '--shadow-1st': '#c9cede' } },
    neon: { name: '赛博霓虹', mode: 'dark', brand: 'linear-gradient(100deg,#00e5cc 0%,#7df9ff 40%,#b388ff 100%)', vars: {
      '--bg-1st': '#0e0b1f', '--bg-2nd': '#161132', '--bg-3rd': '#1e1745',
      '--border-1st': '#241c4f', '--border-2nd': '#35296e', '--border-3rd': '#4b3a94',
      '--text-1st': '#d9d2f7', '--text-2nd': '#a99fe0', '--text-3rd': '#7f74b8',
      '--link-1st': '#00e5cc', '--link-2nd': '#b388ff', '--accent': '#00e5cc',
      '--bg-tree': 'rgba(0,229,204,.10)', '--shadow-1st': '#050310' } },
    dawn: { name: '暖曦', mode: 'dark', brand: 'linear-gradient(100deg,#ffd28a 0%,#ff9e64 50%,#e85d2a 100%)', vars: {
      '--bg-1st': '#1c1714', '--bg-2nd': '#262019', '--bg-3rd': '#32291f',
      '--border-1st': '#332a20', '--border-2nd': '#463a2b', '--border-3rd': '#5f4f39',
      '--text-1st': '#eadfd2', '--text-2nd': '#c2b3a0', '--text-3rd': '#96897a',
      '--link-1st': '#ffab6b', '--link-2nd': '#ffc499', '--accent': '#ff9e64',
      '--bg-tree': 'rgba(255,158,100,.10)', '--shadow-1st': '#120d09' } },
    forest: { name: '苍翠', mode: 'dark', brand: 'linear-gradient(100deg,#86e3ab 0%,#34d399 50%,#22a878 100%)', vars: {
      '--bg-1st': '#101613', '--bg-2nd': '#182119', '--bg-3rd': '#202b22',
      '--border-1st': '#233129', '--border-2nd': '#33453a', '--border-3rd': '#47604f',
      '--text-1st': '#cfe0d4', '--text-2nd': '#9db8a5', '--text-3rd': '#75907e',
      '--link-1st': '#4ade80', '--link-2nd': '#86e3ab', '--accent': '#34d399',
      '--bg-tree': 'rgba(52,211,153,.10)', '--shadow-1st': '#060a08' } },
  };

