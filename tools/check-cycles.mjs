// ESM 循环依赖守卫（P-117）：扫描 js/、client-core/、shared/ 下 .js/.mjs 的静态 import / export ... from
// 与动态 import('字面量') 相对导入，构建有向图并用 Tarjan SCC 求强连通分量；任一 SCC 大小 > 1 或存在
// 自环即判为循环依赖，输出环路径并以退出码 1 失败；无环 exit 0。
// 用法：node tools/check-cycles.mjs [repo-root]   （无需 --experimental-vm-modules）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCAN_DIRS = ['js', 'client-core', 'shared'];
const EXTS = ['', '.js', '.mjs', '/index.js', '/index.mjs'];

function loadTypescript(root) {
  try {
    const req = createRequire(path.join(root, 'server', 'package.json'));
    return req('typescript');
  } catch { /* 无 server/node_modules/typescript 时走注释剥离回退解析 */ }
  try { return createRequire(import.meta.url)('typescript'); } catch { return null; }
}

// 回退用：去掉 // 与 /* */ 注释（保留字符串/模板内容），避免注释里的 import 字样误报
function stripComments(src) {
  let out = '', i = 0;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { i += 2; while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      out += c; i++;
      while (i < src.length) {
        const ch = src[i];
        out += ch; i++;
        if (ch === '\\' && i < src.length) { out += src[i]; i++; continue; }
        if (ch === q) break;
      }
      continue;
    }
    out += c; i++;
  }
  return out;
}

function extractSpecifiersFallback(src) {
  const clean = stripComments(src);
  const specs = [];
  for (const m of clean.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) specs.push(m[1]);
  for (const m of clean.matchAll(/\bimport\s*\(\s*['"](\.[^'"]+)['"]/g)) specs.push(m[1]);
  return specs;
}

function extractSpecifiersAst(ts, fileName, src) {
  const kind = fileName.endsWith('.mts') || fileName.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, kind);
  const specs = [];
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const s = node.moduleSpecifier.text;
      if (s.startsWith('.')) specs.push(s);
    } else if (ts.isCallExpression(node) && node.expression && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const a = node.arguments && node.arguments[0];
      if (a && ts.isStringLiteral(a) && a.text.startsWith('.')) specs.push(a.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

const toPosix = (p) => p.split(path.sep).join('/');

export function buildGraph(rootDir) {
  const root = path.resolve(rootDir);
  const absFiles = [];
  for (const d of SCAN_DIRS) {
    const base = path.join(root, d);
    if (!fs.existsSync(base)) continue;
    for (const rel of fs.readdirSync(base, { recursive: true })) {
      const p = path.join(base, rel);
      if (!/\.(m?js)$/.test(p) || fs.statSync(p).isDirectory()) continue;
      absFiles.push(path.resolve(p));
    }
  }
  const fileSet = new Set(absFiles.map((p) => toPosix(path.relative(root, p))));
  const ts = loadTypescript(root);
  const graph = new Map();
  for (const abs of absFiles) {
    const rel = toPosix(path.relative(root, abs));
    const src = fs.readFileSync(abs, 'utf8');
    const specs = ts ? extractSpecifiersAst(ts, rel, src) : extractSpecifiersFallback(src);
    const deps = new Set();
    for (const s of specs) {
      const target = path.resolve(path.dirname(abs), s);
      let hit = null;
      for (const ext of EXTS) {
        const cand = target + ext;
        if (fileSet.has(toPosix(path.relative(root, cand))) && fs.existsSync(cand) && fs.statSync(cand).isFile()) { hit = cand; break; }
      }
      if (hit) deps.add(toPosix(path.relative(root, hit)));
    }
    graph.set(rel, deps);
  }
  return graph;
}

// Tarjan SCC：返回所有环 SCC 及各 SCC 内一条具体环路径
export function findCycles(graph) {
  let index = 0;
  const indices = new Map(), low = new Map(), onStack = new Set(), stack = [];
  const cyclic = [];
  const strongconnect = (v) => {
    indices.set(v, index); low.set(v, index); index++;
    stack.push(v); onStack.add(v);
    for (const w of graph.get(v) || []) {
      if (!graph.has(w)) continue;
      if (!indices.has(w)) { strongconnect(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), indices.get(w)));
    }
    if (low.get(v) === indices.get(v)) {
      const scc = [];
      let w;
      do { w = stack.pop(); onStack.delete(w); scc.push(w); } while (w !== v);
      const isSelf = scc.length === 1 && (graph.get(scc[0]) || new Set()).has(scc[0]);
      if (scc.length > 1 || isSelf) {
        scc.sort();
        const set = new Set(scc);
        const start = scc[0];
        const pathStack = [start], seen = new Set([start]);
        let cyclePath = [start, start];
        const dfs = (cur) => {
          for (const nxt of graph.get(cur) || []) {
            if (!set.has(nxt)) continue;
            if (nxt === start) { cyclePath = [...pathStack, start]; return true; }
            if (!seen.has(nxt)) {
              seen.add(nxt); pathStack.push(nxt);
              if (dfs(nxt)) return true;
              pathStack.pop();
            }
          }
          return false;
        };
        dfs(start);
        cyclic.push({ scc, cycle: cyclePath });
      }
    }
  };
  for (const v of [...graph.keys()].sort()) if (!indices.has(v)) strongconnect(v);
  return cyclic;
}

function main() {
  const root = path.resolve(process.argv[2] || path.join(HERE, '..'));
  const graph = buildGraph(root);
  const cycles = findCycles(graph);
  for (const c of cycles) {
    console.log(`CYCLE (SCC size=${c.scc.length}): ${c.cycle.join(' -> ')}`);
  }
  console.log(`SUMMARY files=${graph.size} cyclicSccs=${cycles.length} result=${cycles.length ? 'FAIL' : 'PASS'}`);
  process.exit(cycles.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
