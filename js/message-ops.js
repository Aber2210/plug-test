// 消息操作按钮：实现已移至 shared/views/chat/ops.js（P3-1，插件与 Web 共用）
// 这里保留原有导出名，调用方无需改动。
import { el } from './ui.js';
import { MSG_OPS_ICONS, makeMessageOps } from '../shared/views/chat/ops.js';

const { opBtn, messageOps } = makeMessageOps(el);
export { opBtn, messageOps, MSG_OPS_ICONS };
