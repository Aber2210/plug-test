import fs from 'node:fs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Skip string/template/comment literals while scanning braces or parens.
export function matchingDelim(src, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      const e = src.indexOf('\n', i + 2);
      i = e < 0 ? src.length : e;
      continue;
    }
    if (c === '/' && n === '*') {
      const e = src.indexOf('*/', i + 2);
      i = e < 0 ? src.length : e + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (c === openCh) depth++;
    else if (c === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error(`unbalanced ${openCh}${closeCh} from ${openIdx}`);
}

export function extractFunctionSource(src, signature) {
  const sigIdx = src.indexOf(signature);
  if (sigIdx < 0) return null;
  const parenIdx = src.indexOf('(', sigIdx);
  const parenEnd = matchingDelim(src, parenIdx, '(', ')');
  const bodyOpen = src.indexOf('{', parenEnd + 1);
  const bodyClose = matchingDelim(src, bodyOpen, '{', '}');
  return src.slice(sigIdx, bodyClose + 1);
}

export function extractFinallyBodyContaining(src, needle) {
  const idx = src.indexOf(needle);
  if (idx < 0) return null;
  const fIdx = src.lastIndexOf('finally', idx);
  if (fIdx < 0) return null;
  const bodyOpen = src.indexOf('{', fIdx);
  const bodyClose = matchingDelim(src, bodyOpen, '{', '}');
  return src.slice(bodyOpen + 1, bodyClose);
}

export function makeItem(ledgerId) {
  return { ledgerId, pass: false, harnessError: null, checks: [] };
}

export function check(item, id, ok, detail = '') {
  let d;
  try { d = typeof detail === 'string' ? detail : JSON.stringify(detail); } catch { d = String(detail); }
  item.checks.push({ id, pass: Boolean(ok), detail: String(d).slice(0, 2000) });
}

export async function runItem(ledgerId, fn) {
  const item = makeItem(ledgerId);
  try {
    await fn(item);
  } catch (e) {
    item.harnessError = String((e && (e.stack || e.message)) || e).slice(0, 1500);
  }
  item.pass = item.harnessError === null && item.checks.length > 0 && item.checks.every((c) => c.pass);
  return item;
}

export async function waitUntil(pred, timeoutMs = 8000, stepMs = 80) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { if (await pred()) return true; } catch { /* keep polling */ }
    await sleep(stepMs);
  }
  try { return Boolean(await pred()); } catch { return false; }
}

export function writeResult(file, payload) {
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
}
