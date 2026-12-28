// Independent non-fixer probe for g6: A-204, A-205, A-220..A-230 (13 ledgerIds).
// Executed via `node --import tsx tests/cfa/probe-mode-pay.mts <outJson>` with cwd=server/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const outPath = process.argv[2];
const serverDir = process.cwd();
const rootDir = path.resolve(serverDir, '..');
const requireFromServer = createRequire(path.join(serverDir, 'package.json'));
const { migrate } = requireFromServer('drizzle-orm/better-sqlite3/migrator');
const Database = requireFromServer('better-sqlite3');

const assert = (cond: boolean, msg: string) => { if (!cond) throw new Error(msg); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Check = { name: string; pass: boolean; detail: string };
type Item = { checks: Check[]; metrics: Record<string, unknown>; pass?: boolean };
const items: Record<string, Item> = {};
for (const id of ['A-204', 'A-205', 'A-220', 'A-221', 'A-222', 'A-223', 'A-224', 'A-225', 'A-226', 'A-227', 'A-228', 'A-229', 'A-230']) {
  items[id] = { checks: [], metrics: {} };
}
async function check(id: string, name: string, fn: () => Promise<string | void> | string | void) {
  try {
    const detail = await fn();
    items[id].checks.push({ name, pass: true, detail: detail || 'ok' });
  } catch (err: any) {
    items[id].checks.push({ name, pass: false, detail: String(err && err.message ? err.message : err) });
  }
}

async function main() {
  const modeMod: any = await import(pathToFileURL(path.join(serverDir, 'src/services/mode.ts')).href);
  const { openDb } = await import(pathToFileURL(path.join(serverDir, 'src/db/index.ts')).href);
  const { SandboxGateway } = await import(pathToFileURL(path.join(serverDir, 'src/services/payments.ts')).href);
  const { createOrder } = await import(pathToFileURL(path.join(serverDir, 'src/services/orders.ts')).href);
  const { RuntimeConfig } = await import(pathToFileURL(path.join(serverDir, 'src/services/runtime-config.ts')).href);

  const modeSrc = fs.readFileSync(path.join(serverDir, 'src/services/mode.ts'), 'utf8');
  const paySvcSrc = fs.readFileSync(path.join(serverDir, 'src/services/payments.ts'), 'utf8');
  const payRouteSrc = fs.readFileSync(path.join(serverDir, 'src/routes/pay.ts'), 'utf8');

  const cap = { log: [] as string[], info: [] as string[], err: [] as string[] };
  const origLog = console.log, origInfo = console.info, origErr = console.error;
  console.log = (...a: any[]) => { cap.log.push(a.map(String).join(' ')); };
  console.info = (...a: any[]) => { cap.info.push(a.map(String).join(' ')); };
  console.error = (...a: any[]) => { cap.err.push(a.map(String).join(' ')); };

  const savedEnv = { MOOX_MODE: process.env.MOOX_MODE, NODE_ENV: process.env.NODE_ENV, ALLOW: process.env.MOOX_ALLOW_SANDBOX_PAY };
  const restoreEnv = () => {
    for (const [k, v] of [['MOOX_MODE', savedEnv.MOOX_MODE], ['NODE_ENV', savedEnv.NODE_ENV], ['MOOX_ALLOW_SANDBOX_PAY', savedEnv.ALLOW]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
  const resetCap = () => { cap.log.length = 0; cap.info.length = 0; cap.err.length = 0; };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-a-mode-pay-'));
  const modeCleanup: Array<() => void> = [];
  try {
    // Scenario A: opts.vacuum injected failure with partial tmp file + pre-existing .bak sentinel
    const dirA = path.join(tmpRoot, 'inj'); fs.mkdirSync(dirA, { recursive: true });
    const fileA = path.join(dirA, 'moox.db');
    const { db: dbA, sqlite: sqA } = openDb(fileA);
    migrate(dbA, { migrationsFolder: path.join(serverDir, 'migrations') });
    sqA.prepare("INSERT INTO user (id, name, email, role, email_verified, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, ?, ?)").run('u-inj-1', 'InjUser', 'inj@moox.test', Date.now(), Date.now());
    const bakA = `${fileA}.bak`;
    fs.writeFileSync(bakA, Buffer.from('OLD_BACKUP_SENTINEL_987654321'));
    resetCap();
    let threwA = false, errMsgA = '', retA: any = null;
    process.env.MOOX_MODE = 'production';
    try {
      retA = modeMod.bootModeGate(dbA, { vacuum(_sql: string, target: string) { fs.writeFileSync(target, 'PARTIAL_BROKEN_SNAPSHOT'); throw new Error('SIMULATED_ENOSPC_DISK_FULL'); } });
    } catch (e: any) { threwA = true; errMsgA = String(e?.message || e); }
    const usersA = modeMod.userDataOverview(dbA).user;
    const bakContentA = fs.existsSync(bakA) ? fs.readFileSync(bakA).toString('utf8') : null;
    const leftoversA = fs.readdirSync(dirA).filter((f) => f.includes('.tmp-'));
    const capA = { log: [...cap.log], info: [...cap.info], err: [...cap.err] };
    delete process.env.MOOX_MODE;
    const effectiveAfterA = modeMod.effectiveMode(dbA);
    sqA.close();

    await check('A-204', '定向 vacuum 写临时文件失败后抛错中止销毁、保留旧 .bak 与全部用户行、清理临时文件且不改 stamp', () => {
      const m = { threwA, errMsgA, usersA, bakKeptOld: bakContentA === 'OLD_BACKUP_SENTINEL_987654321', leftoversA, effectiveAfterA, retA };
      items['A-204'].metrics.injectedFailure = m;
      assert(threwA, `expected bootModeGate to throw on backup failure, but returned ${JSON.stringify(retA)} with remaining users=${usersA}`);
      assert(usersA === 1, `user data was purged despite backup failure: remaining=${usersA}`);
      assert(bakContentA === 'OLD_BACKUP_SENTINEL_987654321', 'old .bak was overwritten/lost on failed backup');
      assert(leftoversA.length === 0, `temporary snapshot files left behind: ${leftoversA.join(',')}`);
      assert(effectiveAfterA === 'local', `mode stamp changed after aborted backup: effective=${effectiveAfterA}`);
      return `threw=true remainingUsers=${usersA} oldBakIntact=true tmpLeftovers=0 stampStill=${effectiveAfterA}`;
    });

    // Scenario B: real filesystem failure without opts (non-empty directory occupying <db>.bak) -> rename must fail & abort
    const dirB = path.join(tmpRoot, 'realfs'); fs.mkdirSync(dirB, { recursive: true });
    const fileB = path.join(dirB, 'moox.db');
    const { db: dbB, sqlite: sqB } = openDb(fileB);
    migrate(dbB, { migrationsFolder: path.join(serverDir, 'migrations') });
    const bakB = `${fileB}.bak`;
    const insertUserB = () => sqB.prepare("INSERT OR REPLACE INTO user (id, name, email, role, email_verified, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, ?, ?)").run('u-realfs-1', 'RealFs', 'realfs@moox.test', Date.now(), Date.now());
    insertUserB();
    fs.mkdirSync(bakB);
    fs.writeFileSync(path.join(bakB, 'inner-sentinel.txt'), 'KEEP_ME');
    resetCap();
    process.env.MOOX_MODE = 'production';
    let threwB = false, errMsgB = '', retB: any = null;
    try { retB = modeMod.bootModeGate(dbB); } catch (e: any) { threwB = true; errMsgB = String(e?.message || e); }
    const usersB = modeMod.userDataOverview(dbB).user;
    const dirIntactB = fs.existsSync(path.join(bakB, 'inner-sentinel.txt'));
    const leftoversB = fs.readdirSync(dirB).filter((f) => f.includes('.tmp-'));
    sqB.close();
    fs.rmSync(bakB, { recursive: true, force: true });

    await check('A-204', '变体（无 opts 真实文件系统冲突）：目标 .bak 被非空目录占用导致原子替换失败时中止清库并保留数据', () => {
      const m = { threwB, errMsgB, usersB, dirIntactB, leftoversB, retB };
      items['A-204'].metrics.realFsConflict = m;
      assert(threwB && usersB === 1, `expected real fs conflict to abort purge, got threw=${threwB} remainingUsers=${usersB} err=${errMsgB}`);
      assert(dirIntactB && leftoversB.length === 0, `conflict dir / tmp cleanup wrong: intact=${dirIntactB} leftovers=${leftoversB}`);
      return `threw=true remainingUsers=${usersB} tmpLeftovers=0 errorHasAbort=${errMsgB.includes('中止')}`;
    });

    // Scenario C: happy path — pre-existing old .bak atomically replaced by pre-purge SQLite snapshot; main purged
    const dirC = path.join(tmpRoot, 'happy'); fs.mkdirSync(dirC, { recursive: true });
    const fileC = path.join(dirC, 'moox.db');
    const { db: dbC, sqlite: sqC } = openDb(fileC);
    migrate(dbC, { migrationsFolder: path.join(serverDir, 'migrations') });
    sqC.prepare("INSERT INTO user (id, name, email, role, email_verified, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, ?, ?)").run('u-before-purge-1', 'BeforePurge', 'before@moox.test', Date.now(), Date.now());
    const bakC = `${fileC}.bak`;
    fs.writeFileSync(bakC, 'STALE_OLD_BAK');
    resetCap();
    process.env.MOOX_MODE = 'production';
    const retC = modeMod.bootModeGate(dbC);
    const usersMainC = modeMod.userDataOverview(dbC).user;
    let bakUsersC = -1;
    try {
      const bconn = new Database(bakC, { readonly: true });
      bakUsersC = bconn.prepare('SELECT count(*) AS n FROM user').get().n;
      bconn.close();
    } catch {}
    const leftoversC = fs.readdirSync(dirC).filter((f) => f.includes('.tmp-'));
    const capC = { log: [...cap.log], info: [...cap.info], err: [...cap.err] };
    // no-data scenario for A-223
    const dirD = path.join(tmpRoot, 'nodata'); fs.mkdirSync(dirD, { recursive: true });
    const { db: dbD, sqlite: sqD } = openDb(path.join(dirD, 'moox.db'));
    migrate(dbD, { migrationsFolder: path.join(serverDir, 'migrations') });
    resetCap();
    const retD = modeMod.bootModeGate(dbD);
    const capD = { log: [...cap.log], info: [...cap.info], err: [...cap.err] };
    sqD.close();
    sqC.close();

    await check('A-204', '原子备份正常路径：旧 .bak 被销毁前一致性快照原子替换且主库清空、无临时残留', () => {
      items['A-204'].metrics.happyPath = { purged: retC?.purged, usersMainC, bakUsersC, leftoversC };
      assert(retC && retC.purged && usersMainC === 0, `expected purge on happy path, got ${JSON.stringify(retC)} mainUsers=${usersMainC}`);
      assert(bakUsersC === 1, `expected .bak snapshot to contain 1 pre-purge user row, got ${bakUsersC}`);
      assert(leftoversC.length === 0, `tmp leftovers after happy path: ${leftoversC}`);
      return `mainUsersAfter=${usersMainC} bakSnapshotUsers=${bakUsersC} tmpLeftovers=0`;
    });

    // In-memory DB skips file backup without throwing
    await check('A-204', '变体补充：:memory: 库无文件备份需求跳过且不抛错', () => {
      const m = openDb(':memory:');
      migrate(m.db, { migrationsFolder: path.join(serverDir, 'migrations') });
      const bakRes = modeMod.backupBeforeBootPurge(m.db);
      m.sqlite.close();
      assert(bakRes === '', 'memory db backup should return empty string, got ' + bakRes);
      return 'backupBeforeBootPurge(:memory:) === ""';
    });

    // LOG001 static checks: zero console.log in mode.ts
    const consoleLogCount = (modeSrc.match(/console\.log\s*\(/g) || []).length;
    items['A-221'].metrics.staticConsoleLogCount = consoleLogCount;
    items['A-222'].metrics.staticConsoleLogCount = consoleLogCount;
    items['A-223'].metrics.staticConsoleLogCount = consoleLogCount;
    items['A-224'].metrics.staticConsoleLogCount = consoleLogCount;
    items['A-225'].metrics.staticConsoleLogCount = consoleLogCount;
    items['A-226'].metrics.staticConsoleLogCount = consoleLogCount;
    items['A-227'].metrics.staticConsoleLogCount = consoleLogCount;
    items['A-228'].metrics.staticConsoleLogCount = consoleLogCount;

    await check('A-221', '备份成功提示（A-221，原283行）改由 console.info 输出且 mode.ts 无 console.log', () => {
      assert(consoleLogCount === 0, `mode.ts still has ${consoleLogCount} console.log call sites`);
      assert(/console\.info\(`\[mode-gate\] 已先备份当前库/.test(modeSrc), 'backup success message not on console.info');
      const c = capC.info.filter((s) => s.includes('[mode-gate] 已先备份当前库')).length;
      const l = capC.log.filter((s) => s.includes('已先备份当前库')).length;
      assert(c >= 1 && l === 0, `dynamic backup info count=${c} log count=${l}`);
      return `infoCalls=${c} consoleLogCalls=${l}`;
    });
    await check('A-222', '备份失败提示（A-222，原286行）改走错误通道 console.error（非 console.log）且明确中止语义', () => {
      assert(consoleLogCount === 0, `mode.ts still has ${consoleLogCount} console.log call sites`);
      assert(/console\.error\(`\[mode-gate\] 备份失败/.test(modeSrc), 'backup failure message not on console.error');
      assert(!/console\.log\([^\n]*备份失败/.test(modeSrc), 'console.log still used for backup failure');
      const c = capA.err.filter((s) => s.includes('备份失败') && s.includes('中止')).length;
      const l = capA.log.filter((s) => s.includes('备份失败')).length;
      assert(c >= 1 && l === 0, `dynamic backup failure errorLogs=${c} logCalls=${l}`);
      return `errorCalls=${c} consoleLogCalls=${l}`;
    });
    await check('A-223', '无用户域数据 stamp 同步提示（A-223，原308行）改由 console.info 输出', () => {
      assert(consoleLogCount === 0, `mode.ts still has ${consoleLogCount} console.log call sites`);
      assert(/console\.info\("\[mode-gate\] MOOX_MODE=production 且无用户域数据/.test(modeSrc), 'no-data message not on console.info');
      const c = capD.info.filter((s) => s.includes('无用户域数据：持久 stamp 同步为 production')).length;
      const l = capD.log.filter((s) => s.includes('无用户域数据')).length;
      assert(c === 1 && l === 0 && retD && retD.mode === 'production', `no-data info=${c} log=${l}`);
      return `noDataInfoCalls=${c} consoleLogCalls=${l}`;
    });
    await check('A-224', '警告框起始分隔线（A-224，原311行）改由 console.info 输出且位于警告文本之前', () => {
      assert(consoleLogCount === 0, `mode.ts still has ${consoleLogCount} console.log call sites`);
      const bannerIdx = capC.info.findIndex((s) => /^#{20,}$/.test(s.trim()));
      const warnIdx = capC.info.findIndex((s) => s.includes('警告 WARNING'));
      assert(bannerIdx >= 0 && warnIdx > bannerIdx, `opening banner idx=${bannerIdx} warnIdx=${warnIdx} infoLen=${capC.info.length}`);
      return `openingBannerInfoIndex=${bannerIdx} warnIndex=${warnIdx}`;
    });
    await check('A-225', 'MOOX_MODE 与 stamp 冲突警告（A-225，原312行）改由 console.info 输出', () => {
      assert(consoleLogCount === 0, `mode.ts still has ${consoleLogCount} console.log call sites`);
      const c = capC.info.filter((s) => s.includes('警告 WARNING') && s.includes('MOOX_MODE=production') && s.includes('stamp=local')).length;
      assert(c === 1 && !capC.log.some((s) => s.includes('警告 WARNING')), `warning info=${c} log=${capC.log.length}`);
      return `warningInfoCalls=${c} consoleLogCalls=${capC.log.filter((s) => s.includes('警告')).length}`;
    });
    await check('A-226', '检测到用户域测试数据销毁预告（A-226，原313行）改由 console.info 输出', () => {
      assert(consoleLogCount === 0, `mode.ts still has ${consoleLogCount} console.log call sites`);
      const c = capC.info.filter((s) => s.includes('检测到用户域测试数据') && s.includes('启动自动销毁')).length;
      assert(c === 1 && !capC.log.some((s) => s.includes('检测到用户域测试数据')), `purge notice info=${c}`);
      return `noticeInfoCalls=${c} consoleLogCalls=0`;
    });
    await check('A-227', '警告框收尾分隔线（A-227，原314行）改由 console.info 输出且位于销毁预告之后', () => {
      assert(consoleLogCount === 0, `mode.ts still has ${consoleLogCount} console.log call sites`);
      const noticeIdx = capC.info.findIndex((s) => s.includes('检测到用户域测试数据'));
      const afterBanners = capC.info.map((s, idx) => ({ s, idx })).filter((x) => x.idx > noticeIdx && /^#{20,}$/.test(x.s.trim()));
      assert(afterBanners.length === 1, `expected 1 closing banner after notice, got ${afterBanners.length}`);
      return `closingBannerAfterNoticeIndex=${afterBanners[0].idx} noticeIndex=${noticeIdx}`;
    });
    await check('A-228', '用户域数据清空完成统计（A-228，原317行）改由 console.info 输出', () => {
      assert(consoleLogCount === 0, `mode.ts still has ${consoleLogCount} console.log call sites`);
      const c = capC.info.filter((s) => s.includes('用户域数据已清空（local→production）')).length;
      assert(c === 1 && !capC.log.some((s) => s.includes('用户域数据已清空')), `purged summary info=${c}`);
      return `summaryInfoCalls=${c} consoleLogCalls=0`;
    });

    // ---- A-205: SandboxGateway qrContent + orders.ts idempotent replay ----
    const gw = new SandboxGateway();
    await check('A-205', 'SandboxGateway.createOrder qrContent 带 ?ch=<channel>#t=<sandboxToken> 且 token 与 payUrl 一致', () => {
      const r = gw.createOrder({ orderId: 'ord-QR-101', amountCents: 990, channel: 'wechat', publicOrigin: 'https://pay.moox.test/', sandboxToken: 'tok-sandbox-AbC123_-' });
      const pu = new URL(r.payUrl), qu = new URL(r.qrContent);
      const pt = new URLSearchParams(pu.hash.slice(1)).get('t');
      const qt = new URLSearchParams(qu.hash.slice(1)).get('t');
      items['A-205'].metrics.gatewayUnit = { payUrl: r.payUrl, qrContent: r.qrContent, payToken: pt, qrToken: qt };
      assert(qu.origin === 'https://pay.moox.test' && qu.pathname === '/cashier/ord-QR-101', 'qrContent path/origin wrong: ' + r.qrContent);
      assert(qu.searchParams.get('ch') === 'wechat', 'qrContent ch param wrong: ' + r.qrContent);
      assert(qt === 'tok-sandbox-AbC123_-' && qt === pt, `qr hash token (${qt}) != payUrl token (${pt}) or expected sandboxToken`);
      assert(qu.searchParams.get('t') === null, 'token must be in URL hash, not query string');
      return `qrContent=${r.qrContent} qrHashTokenEqualsPayUrl=true`;
    });

    await check('A-205', '变体（渠道/token URL 编码与空 token）：特殊字符正确 encodeURIComponent 编码、无 token 时不带空 hash', () => {
      const specialTok = 'tok/slash+plus=?中';
      const r = gw.createOrder({ orderId: 'ord-QR-202', amountCents: 9900, channel: 'alipay', publicOrigin: 'https://pay2.moox.test', sandboxToken: specialTok });
      const qu = new URL(r.qrContent), pu = new URL(r.payUrl);
      const qt = new URLSearchParams(qu.hash.slice(1)).get('t');
      const pt = new URLSearchParams(pu.hash.slice(1)).get('t');
      assert(qu.searchParams.get('ch') === 'alipay' && qt === specialTok && pt === specialTok, `special token roundtrip failed: ${r.qrContent}`);
      assert(!r.qrContent.includes('中') && r.qrContent.includes('#t='), 'hash token should be URI-encoded');
      const rNo = gw.createOrder({ orderId: 'ord-QR-303', amountCents: 100, channel: 'wechat', publicOrigin: 'https://pay.moox.test', sandboxToken: '' });
      assert(rNo.qrContent === 'https://pay.moox.test/cashier/ord-QR-303?ch=wechat' && !rNo.qrContent.includes('#'), 'empty token should not append hash: ' + rNo.qrContent);
      items['A-205'].metrics.encodingVariant = { specialQr: r.qrContent, noTokenQr: rNo.qrContent };
      return `specialTokenDecodedMatches=true noTokenQr=${rNo.qrContent}`;
    });

    // orders.ts createOrder + replayExistingOrder via real DB + RuntimeConfig + SandboxGateway
    const savedEnv2 = { MOOX_MODE: process.env.MOOX_MODE, ALLOW: process.env.MOOX_ALLOW_SANDBOX_PAY };
    process.env.MOOX_ALLOW_SANDBOX_PAY = '1';
    delete process.env.MOOX_MODE;
    try {
      const dirO = path.join(tmpRoot, 'orders'); fs.mkdirSync(dirO, { recursive: true });
      const { db: dbO, sqlite: sqO } = openDb(path.join(dirO, 'moox.db'));
      migrate(dbO, { migrationsFolder: path.join(serverDir, 'migrations') });
      sqO.prepare("INSERT INTO user (id, name, email, role, email_verified, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, ?, ?)").run('u-pay-1', 'Payer', 'payer@moox.test', Date.now(), Date.now());
      const runtime = new RuntimeConfig(dbO, { base: '', key: '', models: [] }, {});
      const r1: any = await createOrder(dbO, runtime, gw, { userId: 'u-pay-1', actorEmail: 'payer@moox.test', input: { plan: 'pro', period: 'month', channel: 'alipay', clientRequestId: 'cf-a-idem-001' }, publicOrigin: 'https://origin.moox.test/' });
      const r2: any = await createOrder(dbO, runtime, gw, { userId: 'u-pay-1', actorEmail: 'payer@moox.test', input: { plan: 'pro', period: 'month', channel: 'wechat', clientRequestId: 'cf-a-idem-001' }, publicOrigin: 'https://origin.moox.test/' });
      const orderCount = sqO.prepare('SELECT count(*) AS n FROM orders').get().n;
      sqO.close();
      await check('A-205', 'orders.ts 首单与幂等重放（replayExistingOrder）qrContent 均携带最新 sandboxToken 且与 payUrl 一致', () => {
        assert(r1.ok && r2.ok && r2.idempotent === true, `create/replay failed: r1=${JSON.stringify(r1).slice(0,200)} r2=${JSON.stringify(r2).slice(0,200)}`);
        const p1t = new URL(r1.order.payUrl).hash.slice(1) ? new URLSearchParams(new URL(r1.order.payUrl).hash.slice(1)).get('t') : null;
        const q1t = new URL(r1.order.qrContent).hash.slice(1) ? new URLSearchParams(new URL(r1.order.qrContent).hash.slice(1)).get('t') : null;
        const q2u = new URL(r2.order.qrContent), p2u = new URL(r2.order.payUrl);
        const q2t = new URLSearchParams(q2u.hash.slice(1)).get('t'), p2t = new URLSearchParams(p2u.hash.slice(1)).get('t');
        items['A-205'].metrics.ordersReplay = { firstQr: r1.order.qrContent, replayQr: r2.order.qrContent, replayToken: r2.sandboxToken, q2t, orderCount };
        assert(q1t === r1.sandboxToken && p1t === r1.sandboxToken, `first order qr token mismatch: qr=${q1t} tok=${r1.sandboxToken}`);
        assert(r2.order.id === r1.order.id && orderCount === 1, `idempotent replay created new order: count=${orderCount}`);
        assert(q2t && q2t === r2.sandboxToken && q2t === p2t, `replay qr hash token (${q2t}) != replay sandboxToken (${r2.sandboxToken}) or payUrl token (${p2t})`);
        assert(q2u.searchParams.get('ch') === 'alipay' && q2t === r2.sandboxToken, 'replay qr must keep original channel alipay with fresh token');
        return `sameOrderId=true orderCount=${orderCount} replayQrToken==sandboxToken len=${q2t.length} ch=alipay`;
      });
    } finally {
      if (savedEnv2.MOOX_MODE === undefined) delete process.env.MOOX_MODE; else process.env.MOOX_MODE = savedEnv2.MOOX_MODE;
      if (savedEnv2.ALLOW === undefined) delete process.env.MOOX_ALLOW_SANDBOX_PAY; else process.env.MOOX_ALLOW_SANDBOX_PAY = savedEnv2.ALLOW;
    }

    // ---- MNT001 comments: A-229, A-230, A-220 ----
    const forbiddenRe = /\b(TODO|FIXME|HACK|XXX)\b/i;
    await check('A-229', 'payments.ts 接口 queryOrder 对账查询注释去除 TODO 等技术债禁用词并绑定 EXT-PAYMENT-MERCHANT', () => {
      const line = paySvcSrc.split(/\r?\n/).find((l) => l.includes('对账查询')) || '';
      items['A-229'].metrics.line = line.trim();
      assert(line.length > 0, '对账查询 comment not found');
      assert(line.includes('EXT-PAYMENT-MERCHANT'), 'missing EXT-PAYMENT-MERCHANT binding: ' + line);
      assert(!forbiddenRe.test(line), 'comment still contains debt marker: ' + line);
      return `bound EXT-PAYMENT-MERCHANT, forbiddenMarkers=0, len=${line.length}`;
    });
    await check('A-229', '变体：SandboxGateway.queryOrder 注释修改未改变沙箱查询行为（仍返回本地状态机 pending）', async () => {
      const q = await new SandboxGateway().queryOrder('ord-any-123');
      assert(q && q.status === 'pending' && Object.keys(q).length === 1, 'queryOrder return shape changed: ' + JSON.stringify(q));
      return `queryOrder()=${JSON.stringify(q)}`;
    });
    await check('A-230', 'payments.ts SandboxGateway.queryOrder 内联注释去除 TODO 禁用词并绑定 EXT-PAYMENT-MERCHANT', () => {
      const line = paySvcSrc.split(/\r?\n/).find((l) => l.includes('沙箱无渠道侧状态')) || '';
      items['A-230'].metrics.line = line.trim();
      assert(line.length > 0, '沙箱无渠道侧状态 comment not found');
      assert(line.includes('EXT-PAYMENT-MERCHANT'), 'missing EXT-PAYMENT-MERCHANT binding: ' + line);
      assert(!forbiddenRe.test(line), 'comment still contains debt marker: ' + line);
      return `bound EXT-PAYMENT-MERCHANT, forbiddenMarkers=0`;
    });
    await check('A-220', 'pay.ts 外部网关验签注释去除 TODO(其他真实网关) 禁用词并绑定 EXT-PAYMENT-MERCHANT、保留验签/幂等/金额核对说明', () => {
      const lines = payRouteSrc.split(/\r?\n/);
      const idx = lines.findIndex((l) => l.includes('微信 Native Pay'));
      const block = idx >= 0 ? lines.slice(idx, idx + 5).join('\n') : '';
      items['A-220'].metrics.block = block;
      assert(idx >= 0 && block.includes('EXT-PAYMENT-MERCHANT'), 'EXT-PAYMENT-MERCHANT block not found in pay.ts: ' + block);
      assert(!forbiddenRe.test(block), 'pay.ts gateway comment still contains debt marker');
      assert(block.includes('验签') && block.includes('幂等'), 'gateway comment lost verification/idempotency notes: ' + block);
      assert(!payRouteSrc.includes('TODO(其他真实网关)'), 'old TODO(其他真实网关) marker still present');
      return 'EXT-PAYMENT-MERCHANT present, TODO/FIXME markers=0, 验签/幂等 notes preserved';
    });
  } finally {
    console.log = origLog; console.info = origInfo; console.error = origErr;
    restoreEnv();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }

  for (const v of Object.values(items)) v.pass = v.checks.length > 0 && v.checks.every((c) => c.pass);
  fs.writeFileSync(outPath, JSON.stringify(items, null, 2), 'utf8');
}

main().catch((err) => {
  const fallback: Record<string, unknown> = {};
  for (const id of ['A-204', 'A-205', 'A-220', 'A-221', 'A-222', 'A-223', 'A-224', 'A-225', 'A-226', 'A-227', 'A-228', 'A-229', 'A-230']) {
    fallback[id] = { pass: false, harnessError: true, checks: [], metrics: {}, error: String((err as any)?.stack || err) };
  }
  try { fs.writeFileSync(outPath, JSON.stringify(fallback, null, 2), 'utf8'); } catch {}
}).finally(() => process.exit(0));
