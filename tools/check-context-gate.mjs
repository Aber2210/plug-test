#!/usr/bin/env node
// 无限上下文与节点回顾强制门禁（零依赖 ESM，Node >= 20）
// 默认运行（无参数）：全量校验，exit 0 通过 / exit 1 门禁失败。
// 子命令（用于受控状态迁移，任何节点/阶段变化后必须 ack-review 才允许默认门禁通过）：
//   init --goal "<目标>"
//   begin-node <NODE-ID> --phase <phase> --title "<标题>" [--items "A-101,P-101"]
//   transition-node <in_progress|completed|blocked> --summary "<摘要>" [--archive <md文件路径>]
//   set-phase --phase <阶段名> --next "<下一步精确动作>" [--blockers "<开放阻塞，无则写无>"]
//   item-status <ID1,ID2> <open|in_progress|fixed_pending_review|closed|deferred> --batch <BATCH> --evidence <证据路径> [--closed-by <确认方>]
//   log --type <类型> --note "<事实或决策>"
//   checkpoint --reason "<checkpoint 原因>" [--next "<下一步精确动作>"]
//   ack-review --note "<上下文策略回顾结论与台账同步说明（>=20字，非空话）>"
// 兼容直接 node 执行或经绝对路径 node 执行。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CTX_DIR = path.join(ROOT, 'docs/context');
const NODES_DIR = path.join(CTX_DIR, 'nodes');
const STATE_P = path.join(CTX_DIR, 'state.json');
const JOURNAL_P = path.join(CTX_DIR, 'journal.jsonl');
const INDEX_P = path.join(CTX_DIR, 'INDEX.md');
const FACTS_P = path.join(CTX_DIR, 'facts.md');
const STRATEGY_P = path.join(CTX_DIR, 'STRATEGY.md');
const PROTECTED_P = path.join(CTX_DIR, 'protected-hashes.json');
const PROGRESS_P = path.join(ROOT, 'docs/PROGRESS.md');

const MAX_INDEX_LINES = 120;
const MAX_INDEX_BYTES = 14000;
const MAX_EVENTS_SINCE_CHECKPOINT = 30;
const ITEM_STATUSES = new Set(['open', 'in_progress', 'fixed_pending_review', 'closed', 'deferred']);
const NODE_STATUSES = new Set(['pending', 'in_progress', 'completed', 'blocked']);

const nowIso = () => new Date().toISOString();
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}
function sleepMs(ms) {
  const sab = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sab, 0, 0, ms);
}
function atomicReplace(tmp, dest) {
  // Windows AV / search indexer / file watcher transient locks cause EPERM/EBUSY/EACCES on rename.
  // Retry with backoff; never delete destination before rename.
  const delays = [0, 25, 50, 100, 150, 250, 400, 600, 800, 1000];
  let lastErr = null;
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt] > 0) sleepMs(delays[attempt]);
    try {
      fs.renameSync(tmp, dest);
      return;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
    }
  }
  try { fs.unlinkSync(tmp); } catch {}
  throw lastErr;
}
function writeJsonAtomic(p, obj) {
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  atomicReplace(tmp, p);
}
function writeTextAtomic(p, text) {
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf8');
  atomicReplace(tmp, p);
}

function journalHash(seq, prevHash, type, nodeId, at, payloadJson) {
  return sha256Hex(Buffer.from(`${seq}\n${prevHash}\n${type}\n${nodeId}\n${at}\n${payloadJson}`, 'utf8'));
}

function appendJournal(state, type, note, extra = {}) {
  const seq = (state.journal_tip?.seq || 0) + 1;
  const prevHash = state.journal_tip?.hash || 'GENESIS';
  const at = nowIso();
  const nodeId = state.current_node?.id || '';
  const payload = { note: String(note || ''), ...extra };
  const payloadJson = JSON.stringify(payload);
  const hash = journalHash(seq, prevHash, type, nodeId, at, payloadJson);
  const lineObj = { seq, prev_hash: prevHash, hash, at, type, node_id: nodeId, payload };
  fs.appendFileSync(JOURNAL_P, JSON.stringify(lineObj) + '\n', 'utf8');
  state.journal_tip = { seq, hash };
  state.events_since_checkpoint = (state.events_since_checkpoint || 0) + 1;
  state.updated_at = at;
}

function parseArgs(argv) {
  const positional = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, opts };
}

function upsertProgressGateBlock(state) {
  const text = fs.readFileSync(PROGRESS_P, 'utf8').replace(/\r\n/g, '\n');
  const block = renderGateBlock(state);
  const re = /<!-- CONTEXT-GATE-BEGIN -->[\s\S]*?<!-- CONTEXT-GATE-END -->/;
  let next;
  if (re.test(text)) {
    next = text.replace(re, block.trim());
  } else {
    const sec = `\n\n## 5. 整改节点与上下文门禁记录（强制同步区）\n\n> 本区由 \`tools/check-context-gate.mjs\` 自动维护同步块与 \`ctx-review\` 记录；不得手改同步块内容。上下文协议见 \`docs/context/STRATEGY.md\`。\n\n${block.trim()}\n`;
    next = text.trimEnd() + '\n' + sec;
  }
  writeTextAtomic(PROGRESS_P, next);
}

function renderGateBlock(state) {
  const cn = state.current_node || { id: 'NONE', phase: '-', status: 'pending', title: '-', started_at: '-' };
  const lines = [];
  lines.push('<!-- CONTEXT-GATE-BEGIN -->');
  lines.push(`- 当前节点：\`${cn.id}\` ｜ 阶段：${cn.phase} ｜ 状态：${cn.status} ｜ 标题：${cn.title}`);
  lines.push(`- 状态迁移序号 transition_seq = ${state.transition_seq} ｜ 已完成策略回顾序号 reviewed_transition_seq = ${state.reviewed_transition_seq}`);
  lines.push(`- 上次 checkpoint：${state.last_checkpoint?.at || '-'}（原因：${state.last_checkpoint?.reason || '-'}；其后事件数 ${state.events_since_checkpoint || 0}）`);
  lines.push(`- 下一步精确动作：${state.next_action || '-'}`);
  lines.push(`- 开放阻塞：${state.blockers || '无'}`);
  lines.push('');
  lines.push('| 节点 ID | 阶段 | 状态 | 关联遗留 ID | 摘要/证据 |');
  lines.push('|---|---|---|---|---|');
  const ids = Object.keys(state.nodes || {});
  for (const id of ids.slice(-16)) {
    const n = state.nodes[id];
    lines.push(`| \`${id}\` | ${n.phase || '-'} | ${n.status} | ${(n.items || []).map((x) => `\`${x}\``).join(' ') || '-'} | ${String(n.summary || n.title || '').replace(/\|/g, '/').slice(0, 140)} |`);
  }
  lines.push('<!-- CONTEXT-GATE-END -->');
  return lines.join('\n') + '\n';
}

function renderIndex(state) {
  const cn = state.current_node || { id: 'NONE', phase: '-', status: 'pending', title: '-', items: [] };
  const lines = [];
  lines.push('# INDEX — 无限上下文冷启动唯一必读（由 context-gate 维护）');
  lines.push('');
  lines.push(`> 最后更新：${state.updated_at} ｜ 最后策略回顾：seq=${state.reviewed_transition_seq}/${state.transition_seq} ｜ 协议：\`docs/context/STRATEGY.md\``);
  lines.push('');
  lines.push('## Handoff（冷启动摘要）');
  lines.push('');
  lines.push(`- 目标：${state.goal}`);
  lines.push(`- 当前焦点：节点 \`${cn.id}\`（${cn.status}，阶段 ${cn.phase}）— ${cn.title}`);
  lines.push(`- 基线与隔离：初始评审 commit \`${state.base_commit}\`；首评冻结证据已哈希锁死（\`protected-hashes.json\`），勿改首评 \`.audit/\` 与 \`artifacts/tpir/round-01/{out,contract.md,manifest.json}\`。`);
  lines.push('- 恢复顺序：本文件 → `docs/context/state.json` 当前节点字段 → `docs/PROGRESS.md` 同步区 → 本节点 `docs/context/nodes/<ID>.md`（若存在）。对话记忆与磁盘冲突时以磁盘+实测为准。');
  lines.push('');
  lines.push('## 当前节点与下一步');
  lines.push('');
  lines.push(`- 节点状态：\`${cn.id}\` = **${cn.status}**；关联遗留：${(cn.items || []).map((x) => `\`${x}\``).join(' ') || '见 state.json'}。`);
  lines.push(`- 下一步精确动作：${state.next_action || '-'}`);
  lines.push(`- 强制门禁：每次节点迁移后必须更新/核对 \`docs/PROGRESS.md\` 并执行 \`node tools/check-context-gate.mjs ack-review --note "<回顾结论>"\`，再跑默认门禁至 exit 0。`);
  lines.push('');
  lines.push('## 开放阻塞与决策');
  lines.push('');
  lines.push(`- 开放阻塞：${state.blockers || '无'}`);
  lines.push(`- 当前阶段：${state.phase || '-'}`);
  lines.push(`- 证据与代码环境：Node 22 绝对路径见 \`docs/context/facts.md\`；测试浏览器用 \`.chromium-e2e/\` 下 Chromium/CfT + \`.e2e-tools\` Playwright；禁按映像名全局杀进程。`);
  lines.push('');
  lines.push('## 最近完成节点');
  lines.push('');
  lines.push('| 节点 | 状态 | 档案（须看条件见档案头） | 完成时间 |');
  lines.push('|---|---|---|---|');
  const done = Object.values(state.nodes || {}).filter((n) => n.status === 'completed').sort((a, b) => String(b.finished_at || '').localeCompare(String(a.finished_at || '')));
  for (const n of done.slice(0, 10)) {
    lines.push(`| \`${n.id}\` | completed | \`docs/context/nodes/${n.id}.md\` | ${n.finished_at || '-'} |`);
  }
  if (!done.length) lines.push('| （尚无已完成节点） | - | - | - |');
  lines.push('');
  lines.push('## 事实与档案索引');
  lines.push('');
  lines.push('- 现行环境事实与已作废旧结论：`docs/context/facts.md`（只含本快照实测有效事实；旧 `artifacts/context` 在隔离区，严禁当现行事实读）。');
  lines.push('- 完成节点档案：`docs/context/nodes/`；全量事件哈希链：`docs/context/journal.jsonl`（平时不整读，只按需检索尾部/特定 seq）。');
  lines.push('- 遗留项与关闭记录唯一总账：`docs/PROGRESS.md`；63+1 项原始方案与锚点：`docs/reviews/2026-12-26/REPORT.md` 第 6/8 节（只作原始参考，优化后排期以可行性评估文档为准）。');
  lines.push('- 冷启动跳过条件：不排查环境陷阱时不读 `facts.md` 全文；不处理对应批次时不读 `docs/context/nodes/` 旧节点档案。');
  return lines.join('\n') + '\n';
}

function renderSection2And3(state, progressText) {
  // 统一规范为 LF，杜绝 CRLF 行尾残留 '\r' 导致标记匹配失败、混合换行或重复 3.1 块
  const lines = String(progressText).replace(/\r\n/g, '\n').split('\n');
  const sec2Idx = lines.findIndex((l) => l.startsWith('## 2. '));
  const sec3Idx = lines.findIndex((l) => l.startsWith('## 3. '));
  const sec4Idx = lines.findIndex((l) => l.startsWith('## 4. '));
  if (sec2Idx < 0 || sec3Idx < 0 || sec4Idx < 0) throw new Error('PROGRESS.md 缺少标准 ## 2 / ## 3 / ## 4 章节');

  const s2Lines = lines.slice(sec2Idx, sec3Idx);
  const s3Lines = lines.slice(sec3Idx, sec4Idx);
  const headerRows = new Map();
  for (const l of s2Lines) {
    const m = l.match(/^\| `([A-Z]+-\d{3})` \| (.+) \|$/);
    if (m) headerRows.set(m[1], m[2].split(' | '));
  }
  const closedHeaderMarker = '### 3.1 本轮整改已关闭项（机器同步，关闭依据见证据路径）';
  let closedRows = [];
  const cStart = s3Lines.findIndex((l) => l === closedHeaderMarker);
  if (cStart >= 0) {
    for (let i = cStart + 1; i < s3Lines.length; i++) {
      if (s3Lines[i].startsWith('### ') || s3Lines[i].startsWith('## ')) break;
      const m = s3Lines[i].match(/^\| `([A-Z]+-\d{3})` \| (.+) \|$/);
      if (m) closedRows.push([m[1], ...m[2].split(' | ')]);
    }
  } else {
    for (const l of s3Lines) {
      const m = l.match(/^\| `([A-Z]+-\d{3})` \| (.+) \|$/);
      if (m) closedRows.push([m[1], ...m[2].split(' | ')]);
    }
  }
  const allCols = new Map();
  for (const [id, cols] of headerRows) allCols.set(id, cols);
  for (const [id, ...rest] of closedRows) if (!allCols.has(id)) allCols.set(id, rest);

  const openBySev = { P1: [], P2: [], P3: [] };
  const closedList = [];
  for (const id of Object.keys(state.items).sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]))) {
    const it = state.items[id];
    const cols = allCols.get(id) || [it.cat || '整改项', it.title || id, `\`${it.anchor || 'docs/reviews/2026-12-26/REPORT.md'}\``];
    const cat = (cols[0] || it.cat || '').replace(/\|/g, '/');
    const title = (cols[1] || it.title || id).replace(/\|/g, '/');
    const anchorCol = cols[2] || `\`${it.anchor || 'docs/reviews/2026-12-26/REPORT.md'}\``;
    if (it.status === 'closed') {
      closedList.push(`| \`${id}\` | ${cat} | ${title} | 批次 ${it.batch || '-'}；确认方：${it.closed_by || '-'}；证据：\`${it.evidence || '-'}\`；关闭时间 ${it.closed_at || it.updated_at || '-'}`);
    } else {
      const stLabel = { open: '未修', in_progress: '修复中', fixed_pending_review: '已修待独立复评', deferred: `延期（${it.defer_reason || '见报告'}）` }[it.status] || it.status;
      if (openBySev[it.sev]) openBySev[it.sev].push(`| \`${id}\` | ${cat} | ${title} | ${anchorCol} | ${stLabel} |`);
    }
  }

  const newS2 = [
    '## 2. 遗留总表（跨轮累积，按方面分组）',
    '',
    '> 本表由 `tools/check-context-gate.mjs` 按 `docs/context/state.json` 同步（与首评 64 项 ID 一致）。「关闭」必须移入第 3 节并附证据路径；修复者不得自行宣布独立关闭。',
    '',
  ];
  for (const sev of ['P1', 'P2', 'P3']) {
    newS2.push(`### 2.${ { P1: 1, P2: 2, P3: 3 }[sev] } 优先级 ${sev}（${openBySev[sev].length} 项未关闭）`, '');
    newS2.push('| ID | 方面 | 问题摘要 | 证据/首要锚点 | 状态 |', '|---|---|---|---|---|');
    newS2.push(...openBySev[sev], '');
  }

  const cTableHeader = [closedHeaderMarker, '', '| ID | 方面 | 问题摘要 | 关闭批次/确认方/证据/时间 |', '|---|---|---|---|', ...closedList, ''];
  // Keep non-machine text in section 3 (exclusions list etc.) that isn't an old 3.1 block or closed rows
  const s3Rest = [];
  let skipCBlock = false;
  for (let i = 0; i < s3Lines.length; i++) {
    const l = s3Lines[i];
    if (l === closedHeaderMarker) { skipCBlock = true; continue; }
    if (skipCBlock) {
      if (l.startsWith('### ') || l.startsWith('- **')) { skipCBlock = false; }
      else continue;
    }
    s3Rest.push(l);
  }
  // Insert 3.1 right after section 3 intro (first non-heading line or after heading)
  const insertAt = s3Rest[0] && s3Rest[0].startsWith('## 3.') ? (s3Rest[1] === '' ? 2 : 1) : 0;
  const newS3 = [...s3Rest.slice(0, insertAt), ...cTableHeader, ...s3Rest.slice(insertAt)];
  const newLines = [...lines.slice(0, sec2Idx), ...newS2, ...newS3, ...lines.slice(sec4Idx)];
  writeTextAtomic(PROGRESS_P, newLines.join('\n'));
}

function verifyJournalTail(state, errors) {
  if (!fs.existsSync(JOURNAL_P)) { errors.push('缺少 docs/context/journal.jsonl'); return; }
  const content = fs.readFileSync(JOURNAL_P, 'utf8').trim();
  if (!content) { errors.push('journal.jsonl 为空'); return; }
  const lines = content.split('\n');
  const first = JSON.parse(lines[0]);
  if (first.seq !== 1) errors.push(`journal 首行 seq=${first.seq} 应为 1`);
  const fh = journalHash(first.seq, first.prev_hash, first.type, first.node_id, first.at, JSON.stringify(first.payload));
  if (fh !== first.hash) errors.push('journal 首行哈希链校验失败');
  const last = JSON.parse(lines[lines.length - 1]);
  const lh = journalHash(last.seq, last.prev_hash, last.type, last.node_id, last.at, JSON.stringify(last.payload));
  if (lh !== last.hash) errors.push('journal 末行哈希校验失败（疑似被手工篡改）');
  if (!state.journal_tip || state.journal_tip.seq !== last.seq || state.journal_tip.hash !== last.hash) {
    errors.push(`state.json journal_tip (${state.journal_tip?.seq}/${state.journal_tip?.hash?.slice(0, 8)}) 与 journal 末行 (${last.seq}/${last.hash.slice(0, 8)}) 不一致`);
  }
  if (last.prev_hash && lines.length >= 2) {
    const prev = JSON.parse(lines[lines.length - 2]);
    if (last.seq !== prev.seq + 1 || last.prev_hash !== prev.hash) errors.push('journal 末两行 seq/prev_hash 不连续');
  }
}

function runGate() {
  const errors = [];
  for (const [label, p] of [
    ['STRATEGY.md', STRATEGY_P], ['INDEX.md', INDEX_P], ['facts.md', FACTS_P],
    ['state.json', STATE_P], ['journal.jsonl', JOURNAL_P], ['protected-hashes.json', PROTECTED_P], ['docs/PROGRESS.md', PROGRESS_P],
  ]) {
    if (!fs.existsSync(p)) errors.push(`缺少必要文件：${label}`);
  }
  if (errors.length) return errors;

  const state = readJson(STATE_P);
  if (state.schema_version !== 2) errors.push(`state.schema_version=${state.schema_version} 应为 2`);
  if (!state.goal || state.goal.length < 10) errors.push('state.goal 未填写有效目标');
  if (!state.current_node || !state.current_node.id || state.current_node.id === 'NONE') errors.push('未设置当前节点 current_node');
  verifyJournalTail(state, errors);

  // Review gate
  if (state.reviewed_transition_seq !== state.transition_seq) {
    errors.push(`存在未回顾的节点/阶段状态迁移（transition_seq=${state.transition_seq} > reviewed_transition_seq=${state.reviewed_transition_seq}）：必须先回顾 docs/context/STRATEGY.md，核对 INDEX/总账，然后执行 node tools/check-context-gate.mjs ack-review --note "<具体回顾结论>"`);
  }
  const progress = fs.readFileSync(PROGRESS_P, 'utf8');
  if (state.reviewed_transition_seq > 0 && !progress.includes(`ctx-review:seq=${state.reviewed_transition_seq}`)) {
    errors.push(`docs/PROGRESS.md 缺少最近一次已确认的上下文回顾标记 ctx-review:seq=${state.reviewed_transition_seq}`);
  }
  const mBlock = progress.match(/<!-- CONTEXT-GATE-BEGIN -->[\s\S]*?<!-- CONTEXT-GATE-END -->/);
  if (!mBlock || (mBlock[0] + '\n').replace(/\r\n/g, '\n') !== renderGateBlock(state).replace(/\r\n/g, '\n')) {
    errors.push('docs/PROGRESS.md 的 CONTEXT-GATE 同步块与 state.json 不一致（禁止手改同步块；请通过门禁子命令同步）');
  }
  if ((state.events_since_checkpoint || 0) > MAX_EVENTS_SINCE_CHECKPOINT) {
    errors.push(`距上次 checkpoint 已积累 ${state.events_since_checkpoint} 条事件（上限 ${MAX_EVENTS_SINCE_CHECKPOINT}）：执行 checkpoint --reason ... 落盘后再继续`);
  }

  // INDEX structure and size
  const indexText = fs.readFileSync(INDEX_P, 'utf8');
  const indexLines = indexText.split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
  const indexBytes = Buffer.byteLength(indexText, 'utf8');
  if (indexLines.length > MAX_INDEX_LINES) errors.push(`INDEX.md 行数 ${indexLines.length} 超过硬上限 ${MAX_INDEX_LINES}`);
  if (indexBytes > MAX_INDEX_BYTES) errors.push(`INDEX.md 字节数 ${indexBytes} 超过硬上限 ${MAX_INDEX_BYTES}`);
  for (const h of ['## Handoff（冷启动摘要）', '## 当前节点与下一步', '## 开放阻塞与决策', '## 最近完成节点', '## 事实与档案索引']) {
    if (!indexText.includes(h)) errors.push(`INDEX.md 缺少必需章节：${h}`);
  }
  if (state.current_node && !indexText.includes(state.current_node.id)) errors.push(`INDEX.md 未包含当前节点 ID ${state.current_node.id}`);
  if (indexText.includes('_context/INDEX') || indexText.includes('artifacts/context/')) errors.push('INDEX.md 引用了已作废的 _context/ 或 artifacts/context/ 旧路径');

  // PROGRESS open/closed consistency with state.items
  const l2s = progress.indexOf('## 2. ');
  const l3s = progress.indexOf('## 3. ');
  const l31s = progress.indexOf('### 3.1 ');
  if (l2s < 0 || l3s < 0 || l31s < 0) {
    errors.push('docs/PROGRESS.md 缺少标准第 2 节、第 3 节或 ### 3.1 机器同步关闭表');
  } else {
    const openPart = progress.slice(l2s, l3s);
    const closedPart = progress.slice(l31s, progress.indexOf('\n## 4.', l31s) >= 0 ? progress.indexOf('\n## 4.', l31s) : undefined);
    const openIds = new Set([...openPart.matchAll(/^\| `([A-Z]+-\d{3})` \|/gm)].map((m) => m[1]));
    const closedIds = new Set([...closedPart.matchAll(/^\| `([A-Z]+-\d{3})` \|/gm)].map((m) => m[1]));
    const expectedOpen = new Set(Object.keys(state.items || {}).filter((id) => state.items[id].status !== 'closed'));
    const expectedClosed = new Set(Object.keys(state.items || {}).filter((id) => state.items[id].status === 'closed'));
    const diffOpen = [...expectedOpen].filter((x) => !openIds.has(x));
    const extraOpen = [...openIds].filter((x) => !expectedOpen.has(x));
    const diffClosed = [...expectedClosed].filter((x) => !closedIds.has(x));
    const extraClosed = [...closedIds].filter((x) => !expectedClosed.has(x));
    if (diffOpen.length || extraOpen.length || diffClosed.length || extraClosed.length) {
      errors.push(`PROGRESS 未决/关闭表与 state.items 不一致：未决缺 ${diffOpen} 未决多 ${extraOpen} 关闭缺 ${diffClosed} 关闭多 ${extraClosed}`);
    }
    for (const [id, it] of Object.entries(state.items || {})) {
      if (it.status === 'closed') {
        if (!it.evidence || !fs.existsSync(path.resolve(ROOT, it.evidence))) errors.push(`已关闭项 ${id} 的证据路径不存在：${it.evidence}`);
        if (!it.closed_by || it.closed_by === 'fixer_self') errors.push(`已关闭项 ${id} 缺少非 fixer_self 的确认方 closed_by`);
        if (it.sev === 'P1' && it.closed_by === 'main_fixer_self') errors.push(`P1 项 ${id} 不能由主修复者自审关闭（closed_by=${it.closed_by}）`);
      }
      if (it.status === 'deferred' && (!it.defer_reason || it.defer_reason.length < 12 || !it.approved_by)) {
        errors.push(`延期项 ${id} 缺具体 defer_reason（>=12字）或 approved_by`);
      }
    }
  }

  // Completed node archives
  for (const [nid, n] of Object.entries(state.nodes || {})) {
    if (n.status === 'completed') {
      const np = path.join(NODES_DIR, `${nid}.md`);
      if (!fs.existsSync(np)) {
        errors.push(`已完成节点 ${nid} 缺少档案 docs/context/nodes/${nid}.md`);
      } else {
        const nt = fs.readFileSync(np, 'utf8');
        if (!nt.includes('须看：') || !nt.includes('可跳过：')) errors.push(`节点档案 ${nid}.md 缺少「须看：/可跳过：」两行头`);
      }
    }
  }

  // Protected hashes & repo-dual snapshot — external review artifacts exist only in main workspace;
  // in a linked git worktree (e.g. TPIR work-fixed) skip external-file checks while keeping all state/ledger checks.
  let isLinkedWorktree = false;
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const absCommon = path.resolve(ROOT, commonDir);
    isLinkedWorktree = absCommon !== path.resolve(ROOT, '.git');
  } catch { isLinkedWorktree = false; }
  const prot = readJson(PROTECTED_P);
  for (const [rel, expected] of Object.entries(prot.files || {})) {
    if (isLinkedWorktree && (rel.startsWith('.git/') || rel.startsWith('artifacts/tpir/'))) continue;
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) { errors.push(`受保护历史/首评文件缺失：${rel}`); continue; }
    const actual = sha256Hex(Buffer.from(fs.readFileSync(p).toString('utf8').replace(/\r\n/g, '\n'), 'utf8'));
    if (actual !== expected) errors.push(`受保护历史/首评文件被改动：${rel}（sha256 不匹配，禁止篡改证据）`);
  }
  for (const relDir of (isLinkedWorktree ? [] : (prot.dirs || []))) {
    const p = path.join(ROOT, relDir);
    if (!fs.existsSync(p) || !fs.readdirSync(p).length) errors.push(`受保护目录缺失或为空：${relDir}`);
  }

  // Chrome root underscore guard
  for (const name of fs.readdirSync(ROOT)) {
    if (name.startsWith('_') && name !== '_locales') errors.push(`仓库根存在非 _locales 的 "_" 项（Chrome 拒载）：${name}`);
  }

  return errors;
}

function loadStateOrDie() {
  if (!fs.existsSync(STATE_P)) {
    console.error('state.json 不存在，请先运行 init');
    process.exit(2);
  }
  return readJson(STATE_P);
}

function requireFreshReviewOrWarn(state) {
  if (state.reviewed_transition_seq !== state.transition_seq) {
    console.log(`[context-gate] 状态已迁移到 transition_seq=${state.transition_seq}。下一步必须先核对 docs/PROGRESS.md 并运行：`);
    console.log(`  node tools/check-context-gate.mjs ack-review --note "<回顾 STRATEGY 后的结论与台账同步说明（>=20字）>"`);
    console.log('[context-gate] 在完成 ack-review 之前，默认门禁会保持 FAIL（这是设计行为）。');
  }
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'check';
  const rest = cmd === 'check' ? argv : argv.slice(1);
  const { positional, opts } = parseArgs(rest);

  if (cmd === 'init') {
    if (fs.existsSync(STATE_P)) {
      console.error('state.json 已存在；拒绝重复 init 覆盖。如需修改目标请直接编辑 state.json 后跑 checkpoint。');
      process.exit(2);
    }
    fs.mkdirSync(NODES_DIR, { recursive: true });
    const goal = String(opts.goal || '').trim();
    if (goal.length < 10) { console.error('init 需要 --goal（>=10字）'); process.exit(2); }
    // Build items from master-mapping.json
    const mm = readJson(path.join(ROOT, 'docs/reviews/2026-12-26/master-mapping.json'));
    const progress = fs.readFileSync(PROGRESS_P, 'utf8');
    const items = {};
    for (const [id, sources] of Object.entries(mm.master_to_sources)) {
      const rowM = progress.match(new RegExp('^\\| `' + id + '` \\| (.+) \\|$', 'm'));
      let sev = 'P2', cat = '', title = id, anchor = '';
      if (rowM) {
        const parts = rowM[1].split(' | ');
        cat = parts[0]; title = parts[1];
        const am = (parts[2] || '').match(/`([^`]+)`/);
        anchor = am ? am[1] : '';
      }
      const i21 = progress.indexOf('### 2.1');
      const i22 = progress.indexOf('### 2.2');
      const i23 = progress.indexOf('### 2.3');
      const i24 = progress.indexOf('### 2.4');
      const rowRe = new RegExp('^\\| `' + id + '` \\|', 'm');
      if (progress.slice(i21, i22).match(rowRe)) sev = 'P1';
      else if (progress.slice(i22, i23).match(rowRe)) sev = 'P2';
      else if (progress.slice(i23, i24).match(rowRe)) sev = 'P3';
      items[id] = { status: id === 'P-123' ? 'open' : 'open', sev, cat, title, anchor, sources, batch: '', evidence: '', closed_by: '', updated_at: nowIso() };
    }
    const state = {
      schema_version: 2,
      created_at: nowIso(),
      updated_at: nowIso(),
      goal,
      base_commit: '33e9540e6c9a96dc1849e14c07a3eaf537956ed0',
      phase: 'context-and-plan',
      next_action: '完成上下文机制落盘与门禁自测，随后进入 63+1 项可行性评估与优化排批',
      blockers: '无',
      current_node: null,
      nodes: {},
      items,
      transition_seq: 1,
      reviewed_transition_seq: 0,
      events_since_checkpoint: 0,
      last_checkpoint: null,
      journal_tip: null,
    };
    appendJournal(state, 'init', `初始化无限上下文 v2 状态，纳入 ${Object.keys(items).length} 个主遗留 ID`);
    writeJsonAtomic(STATE_P, state);
    // Protected hashes (initial review artifacts frozen forever)
    const protectFiles = [
      '.git/moox-audit-quarantine-2026-12-26/ARCHIVE-MANIFEST.json',
      'artifacts/tpir/round-01/contract.md',
      'artifacts/tpir/round-01/bundle/manifest.json',
      'artifacts/tpir/round-01/out/seat-a.md',
      'artifacts/tpir/round-01/out/seat-b.md',
      'artifacts/tpir/round-01/out/seat-c.md',
      'artifacts/tpir/round-01/out/seat-d.md',
      'artifacts/tpir/round-01/arbitration.md',
      'artifacts/tpir/round-01/telemetry.json',
      'docs/reviews/2026-12-26/00-archive-record.md',
      'docs/reviews/2026-12-26/00-baseline-readiness.md',
      'docs/reviews/2026-12-26/01-redundancy-dirty-perf.md',
      'docs/reviews/2026-12-26/02-comprehensive-audit.md',
      'docs/reviews/2026-12-26/03-dual-check-reconciliation.md',
      'docs/reviews/2026-12-26/REPORT.md',
      'docs/reviews/2026-12-26/master-mapping.json',
      'docs/PLAYBOOK-code-audit-tpir.md',
    ];
    const files = {};
    for (const rel of protectFiles) files[rel] = sha256Hex(fs.readFileSync(path.join(ROOT, rel)));
    writeJsonAtomic(PROTECTED_P, { files, dirs: ['.git/moox-review-snapshot-2026-12-26/repo-dual', '.git/moox-audit-quarantine-2026-12-26/repo'] });
    if (!fs.existsSync(FACTS_P)) {
      writeTextAtomic(FACTS_P, [
        '# facts — 现行有效事实库（只存本快照实测验证的事实；旧结论作废须显式列出）',
        '',
        '> 更新规则：新事实覆盖旧事实时，必须同步在下方「已作废结论（防误信）」写明被推翻的旧结论与推翻证据；禁止让两条互斥事实同时看似有效。格式：日期 ｜ 事实 ｜ 验证依据。',
        '',
        '## 环境（2026-12-26 实测）',
        '',
        '- 2026-12-26 ｜ win32 / Git Bash(MSYS) 下 Node spawn(..., stdio:"pipe") 拉起长驻服务端或浏览器易 0 输出挂起；原生 PowerShell 工具或 Python subprocess.run(capture_output=True, encoding="utf-8", errors="replace") 稳定 ｜ 基线评估 smoke 438/438、Playwright 实测',
        '- 2026-12-26 ｜ node 不在默认 PATH；Node 22 可执行文件为 C:\\Users\\Admin\\.workbuddy\\binaries\\node\\versions\\22.23.4-6\\node.exe；Python 脚本里 subprocess 调 node 必须传该绝对路径 ｜ 基线实测',
        '- 2026-12-26 ｜ 可用浏览器：`.chromium-e2e/chrome-win/chrome.exe`（Chromium 快照）与 `.chromium-e2e/.cfte2e/chrome-win64/chrome.exe`（CfT 158）；Playwright 位于 `.e2e-tools/node_modules/playwright-core`；加载扩展建议带 `--disable-features=DisableLoadExtensionCommandLineSwitch` ｜ 基线 test:ext 12/12 实测',
        '- 2026-12-26 ｜ Windows PowerShell 5.1（`powershell`）会把无 UTF-8 BOM 且含中文字面量的 `.ps1` 按 GBK 读乱（slow-api 因此假失败）；`pwsh` 7 按 UTF-8 读正常 ｜ slow-api A/B 实测',
        '- 2026-12-26 ｜ 沙箱禁止部分 junction 创建（WinError 448）；Python 自定义 env 若丢 `SystemRoot` 会致 Node CSPRNG exit 134 → 一律 `os.environ.copy()` ｜ 双检环境记录',
        '- 2026-12-26 ｜ 终止测试进程只能按自己 spawn 记录并落盘的 PID 精确终止，严禁 `taskkill /IM` 按映像名全局杀用户浏览器 ｜ 历史事故教训',
        '',
        '## 已作废结论（防误信：禁止把旧隔离区 facts 里的这些说法当现状）',
        '',
        '- [已作废] “Playwright 验证 MV3 SW 全部不可用 / 扩展页无法加载” → 2026-12-26 基线 Playwright `test:ext` 12/12 PASS、`extension-boot` 断言 3/3 PASS、协调者主仓根加载扩展 SW 正常（根 `_` 目录清理后）。',
        '- [已作废] “docs/GIT-VERSIONING.md 写的 tag `baseline-v4.19.0` 已存在” → `git tag --list` 实测只有 `baseline-v4.18.7` 与 `pre-ui-group-v5.1`。',
        '- [已作废] 旧 `artifacts/context/facts.md` 中版本 `4.18.7` / smoke `431` / 旧基线 commit `992ab1a` → 当前基线 commit `33e9540e`、manifest `4.19.3`、smoke 实测 438 项。',
        '',
      ].join('\n'), 'utf8');
    }
    state.last_checkpoint = { at: nowIso(), reason: 'init 初始 checkpoint', transition_seq: state.transition_seq };
    state.events_since_checkpoint = 0;
    writeJsonAtomic(STATE_P, state);
    writeTextAtomic(INDEX_P, renderIndex(state));
    upsertProgressGateBlock(state);
    renderSection2And3(state, fs.readFileSync(PROGRESS_P, 'utf8'));
    upsertProgressGateBlock(state);
    console.log(JSON.stringify({ ok: true, action: 'init', items: Object.keys(items).length, note: '请完成 ack-review 使首次门禁 PASS' }));
    return;
  }

  const state = loadStateOrDie();

  if (cmd === 'begin-node') {
    const id = positional[0];
    if (!id || !opts.phase || !opts.title) { console.error('用法: begin-node <ID> --phase <phase> --title "<标题>" [--items "A-1,B-1"]'); process.exit(2); }
    if (state.current_node && state.current_node.status === 'in_progress') {
      console.error(`当前已有进行中的节点 ${state.current_node.id}，请先 transition-node completed 或 blocked`);
      process.exit(2);
    }
    const items = opts.items ? String(opts.items).split(',').map((s) => s.trim()).filter(Boolean) : [];
    const node = { id, phase: String(opts.phase), title: String(opts.title), status: 'in_progress', started_at: nowIso(), finished_at: '', items, summary: '' };
    state.nodes[id] = node;
    state.current_node = { ...node };
    if (opts.phase) state.phase = String(opts.phase);
    state.next_action = String(opts.next || `执行节点 ${id}：${opts.title}`);
    state.transition_seq += 1;
    appendJournal(state, 'node_begin', `开始节点 ${id}：${opts.title}`, { node: id, items });
    writeJsonAtomic(STATE_P, state);
    writeTextAtomic(INDEX_P, renderIndex(state));
    upsertProgressGateBlock(state);
    requireFreshReviewOrWarn(state);
    return;
  }

  if (cmd === 'transition-node') {
    const st = positional[0];
    if (!['in_progress', 'completed', 'blocked'].includes(st)) { console.error('状态须为 in_progress/completed/blocked'); process.exit(2); }
    if (!state.current_node) { console.error('无当前节点'); process.exit(2); }
    const id = state.current_node.id;
    state.current_node.status = st;
    const summary = String(opts.summary || '');
    if (st === 'completed') {
      const archiveSrc = opts.archive ? path.resolve(ROOT, String(opts.archive)) : null;
      if (!archiveSrc || !fs.existsSync(archiveSrc)) { console.error('completed 节点必须提供 --archive <已写好的档案 md 路径>'); process.exit(2); }
      const atxt = fs.readFileSync(archiveSrc, 'utf8');
      if (!atxt.includes('须看：') || !atxt.includes('可跳过：')) { console.error('档案文件必须含「须看：」「可跳过：」两行头'); process.exit(2); }
      writeTextAtomic(path.join(NODES_DIR, `${id}.md`), atxt);
    }
    state.current_node.summary = summary || state.current_node.title;
    state.current_node.finished_at = st === 'in_progress' ? '' : nowIso();
    state.nodes[id] = { ...state.current_node };
    state.transition_seq += 1;
    appendJournal(state, 'node_transition', `节点 ${id} 状态迁移为 ${st}：${summary}`, { node: id, status: st, summary });
    writeJsonAtomic(STATE_P, state);
    writeTextAtomic(INDEX_P, renderIndex(state));
    upsertProgressGateBlock(state);
    requireFreshReviewOrWarn(state);
    return;
  }

  if (cmd === 'set-phase') {
    if (!opts.phase || !opts.next) { console.error('用法: set-phase --phase <阶段> --next "<下一步>" [--blockers "<阻塞或无>"]'); process.exit(2); }
    state.phase = String(opts.phase);
    state.next_action = String(opts.next);
    if (opts.blockers !== undefined) state.blockers = String(opts.blockers);
    if (state.current_node && opts.title) state.current_node.title = String(opts.title);
    if (state.current_node && opts.title) state.nodes[state.current_node.id].title = String(opts.title);
    state.transition_seq += 1;
    appendJournal(state, 'phase_change', `阶段切换为 ${opts.phase}；下一步：${opts.next}`, { phase: state.phase, blockers: state.blockers });
    writeJsonAtomic(STATE_P, state);
    writeTextAtomic(INDEX_P, renderIndex(state));
    upsertProgressGateBlock(state);
    requireFreshReviewOrWarn(state);
    return;
  }

  if (cmd === 'item-add') {
    const id = String(positional[0] || '').trim();
    if (!/^[APUNB]-\d{3}$/.test(id)) { console.error('item-add 需合法三段数字 ID（如 U-124，匹配总账正则）'); process.exit(2); }
    if (state.items[id]) { console.error('ID 已存在：' + id); process.exit(2); }
    const sev = String(opts.sev || 'P2');
    if (!['P1', 'P2', 'P3'].includes(sev)) { console.error('sev 须 P1/P2/P3'); process.exit(2); }
    state.items[id] = {
      status: String(opts.status || 'in_progress'),
      sev,
      cat: String(opts.cat || 'correctness/整改中新发现'),
      title: String(opts.title || '').trim(),
      anchor: String(opts.anchor || '').trim(),
      sources: opts.src ? String(opts.src).split(',') : ['REMEDIATION-NEW'],
      batch: String(opts.batch || 'BATCH-G3-ALL'),
      evidence: '', closed_by: '', updated_at: nowIso(),
    };
    if (!state.items[id].title) { console.error('需要 --title'); process.exit(2); }
    state.transition_seq += 1;
    appendJournal(state, 'item_add', `新增整改期交叉发现主项 ${id}：${state.items[id].title}`, { id, sev });
    writeJsonAtomic(STATE_P, state);
    renderSection2And3(state, fs.readFileSync(PROGRESS_P, 'utf8'));
    upsertProgressGateBlock(state);
    writeTextAtomic(INDEX_P, renderIndex(state));
    requireFreshReviewOrWarn(state);
    return;
  }

  if (cmd === 'item-status') {
    const ids = String(positional[0] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const st = positional[1];
    if (!ids.length || !ITEM_STATUSES.has(st)) { console.error('用法: item-status <IDs逗号分隔> <open|in_progress|fixed_pending_review|closed|deferred> --batch <B> --evidence <路径> [--closed-by <方>] [--defer-reason <理由> --approved-by <人>]'); process.exit(2); }
    for (const id of ids) {
      if (!state.items[id]) { console.error(`未知主 ID：${id}`); process.exit(2); }
      const it = state.items[id];
      it.status = st;
      if (opts.batch !== undefined) it.batch = String(opts.batch);
      if (opts.evidence !== undefined) it.evidence = String(opts.evidence);
      if (st === 'closed') {
        if (!it.evidence || !fs.existsSync(path.resolve(ROOT, it.evidence))) { console.error(`${id} closed 需存在 --evidence 文件`); process.exit(2); }
        it.closed_by = String(opts['closed-by'] || '');
        it.closed_at = nowIso();
        if (!it.closed_by || it.closed_by === 'fixer_self') { console.error(`${id} closed 需 --closed-by 指明独立/复评确认方（不可 fixer_self）`); process.exit(2); }
      }
      if (st === 'deferred') {
        it.defer_reason = String(opts['defer-reason'] || '');
        it.approved_by = String(opts['approved-by'] || '');
        if (it.defer_reason.length < 12 || !it.approved_by) { console.error(`${id} deferred 需具体 defer_reason 和 approved_by`); process.exit(2); }
      }
      it.updated_at = nowIso();
    }
    state.transition_seq += 1;
    appendJournal(state, 'item_status', `条目 ${ids.join(',')} → ${st}`, { ids, status: st, batch: String(opts.batch || ''), evidence: String(opts.evidence || '') });
    // Persist state before syncing PROGRESS tables (renderSection2And3 reads state object directly, fine)
    writeJsonAtomic(STATE_P, state);
    renderSection2And3(state, fs.readFileSync(PROGRESS_P, 'utf8'));
    upsertProgressGateBlock(state);
    writeTextAtomic(INDEX_P, renderIndex(state));
    requireFreshReviewOrWarn(state);
    return;
  }

  if (cmd === 'log') {
    const note = String(opts.note || '');
    if (!note) { console.error('log 需要 --note'); process.exit(2); }
    appendJournal(state, String(opts.type || 'note'), note);
    writeJsonAtomic(STATE_P, state);
    upsertProgressGateBlock(state);
    console.log(JSON.stringify({ ok: true, action: 'log', seq: state.journal_tip.seq, events_since_checkpoint: state.events_since_checkpoint }));
    return;
  }

  if (cmd === 'checkpoint') {
    const reason = String(opts.reason || '定期上下文落盘 checkpoint');
    if (opts.next) state.next_action = String(opts.next);
    if (opts.blockers !== undefined) state.blockers = String(opts.blockers);
    state.last_checkpoint = { at: nowIso(), reason, transition_seq: state.transition_seq };
    state.events_since_checkpoint = 0;
    appendJournal(state, 'checkpoint', `checkpoint：${reason}`);
    // Reset counter AFTER recording checkpoint event so count reflects post-checkpoint events cleanly
    state.events_since_checkpoint = 0;
    state.last_checkpoint.at = nowIso();
    writeJsonAtomic(STATE_P, state);
    writeTextAtomic(INDEX_P, renderIndex(state));
    upsertProgressGateBlock(state);
    console.log(JSON.stringify({ ok: true, action: 'checkpoint', journal_seq: state.journal_tip.seq }));
    return;
  }

  if (cmd === 'ack-review') {
    const note = String(opts.note || '').trim();
    const banned = /^(ok|已回顾|done|通过|没问题|reviewed|done review)[。\.!！\s]*$/i;
    if (note.length < 20 || banned.test(note)) {
      console.error('ack-review 需要 --note 提供 >=20 字的具体上下文策略回顾结论（说明回顾后确认/调整了哪些状态、索引、事实或下一步），拒绝空话。');
      process.exit(2);
    }
    const indexText = fs.readFileSync(INDEX_P, 'utf8');
    if (state.current_node && !indexText.includes(state.current_node.id)) {
      console.error('INDEX.md 未包含当前节点 ID，不能确认回顾完成');
      process.exit(2);
    }
    state.reviewed_transition_seq = state.transition_seq;
    state.updated_at = nowIso();
    // Ensure manual review log exists outside auto block in section 5
    let progress = fs.readFileSync(PROGRESS_P, 'utf8');
    const markerLine = `- ctx-review:seq=${state.reviewed_transition_seq} [${nowIso()}] 节点 ${state.current_node?.id || '-'}：${note.replace(/\n/g, ' ')}`;
    const reviewHeader = '### 5.1 上下文策略回顾记录（每次状态迁移后必填，append-only）';
    if (!progress.includes(reviewHeader)) {
      progress = progress.trimEnd() + `\n\n${reviewHeader}\n\n${markerLine}\n`;
    } else {
      progress = progress.trimEnd() + `\n${markerLine}\n`;
    }
    writeTextAtomic(PROGRESS_P, progress);
    appendJournal(state, 'context_review', markerLine, { reviewed_seq: state.reviewed_transition_seq });
    writeJsonAtomic(STATE_P, state);
    writeTextAtomic(INDEX_P, renderIndex(state));
    // Auto block's reviewed_transition_seq changed -> refresh block (review log outside block is preserved)
    upsertProgressGateBlock(state);
    console.log(`[context-gate] ack-review 已记录 seq=${state.reviewed_transition_seq}`);
    // Fall through to run full gate below
  }

  if (cmd === 'repair') {
    // Reconcile derived views deterministically from canonical state.json; reconcile journal tip only if
    // journal contains valid hash-chained lines extending state.journal_tip (never truncates journal).
    const lines = fs.readFileSync(JOURNAL_P, 'utf8').trim().split('\n');
    let last = JSON.parse(lines[lines.length - 1]);
    const prev = lines.length >= 2 ? JSON.parse(lines[lines.length - 2]) : null;
    const lh = journalHash(last.seq, last.prev_hash, last.type, last.node_id, last.at, JSON.stringify(last.payload));
    if (lh !== last.hash) { console.error('repair 拒绝：journal 末行自身哈希无效，拒绝猜测篡改'); process.exit(2); }
    if (prev && (last.seq !== prev.seq + 1 || last.prev_hash !== prev.hash)) { console.error('repair 拒绝：journal 末两行链断裂'); process.exit(2); }
    state.journal_tip = { seq: last.seq, hash: last.hash };
    renderSection2And3(state, fs.readFileSync(PROGRESS_P, 'utf8'));
    upsertProgressGateBlock(state);
    writeTextAtomic(INDEX_P, renderIndex(state));
    writeJsonAtomic(STATE_P, state);
    appendJournal(state, 'repair', `执行派生视图修复自愈，journal 末 seq=${state.journal_tip.seq}`);
    writeJsonAtomic(STATE_P, state);
    upsertProgressGateBlock(state);
    console.log('[context-gate] repair 完成（已从 state.json 重建 INDEX 与 PROGRESS 同步区/未决关闭表）');
  }

  // Default 'check' or after ack-review
  const errors = runGate();
  if (errors.length) {
    console.error(`CONTEXT-GATE FAIL（${errors.length} 项）：`);
    for (const e of errors) console.error('  - ' + e);
    process.exit(1);
  }
  const st = readJson(STATE_P);
  console.log(`CONTEXT-GATE PASS | node=${st.current_node?.id} status=${st.current_node?.status} transition_seq=${st.transition_seq} reviewed_seq=${st.reviewed_transition_seq} items_closed=${Object.values(st.items).filter((x) => x.status === 'closed').length}/${Object.keys(st.items).length}`);
  process.exit(0);
}

main();
