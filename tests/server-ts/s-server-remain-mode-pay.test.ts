import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { openDb } from "../../server/src/db/index.js";
import { bootModeGate, readModeStamp, setModeStamp, userDataOverview } from "../../server/src/services/mode.js";
import { SandboxGateway, newSandboxToken } from "../../server/src/services/payments.js";
import { createOrder } from "../../server/src/services/orders.js";

if (!process.env.MOOX_AUTH_SECRET) {
  process.env.MOOX_AUTH_SECRET = "unit-test-remain-mode-pay-secret-0123456789abcdef0123456789abcdef";
}

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const requireFromServer = createRequire(path.join(serverDir, "package.json"));
const { migrate } = requireFromServer("drizzle-orm/better-sqlite3/migrator") as typeof import("drizzle-orm/better-sqlite3/migrator");

type ReadonlySqlite = {
  prepare(sql: string): { get(): unknown; all(): Array<Record<string, unknown>> };
  close(): void;
};
const BetterSqliteCtor = requireFromServer("better-sqlite3") as new (
  file: string,
  opts?: { readonly?: boolean },
) => ReadonlySqlite;

const MODE_ENV_KEYS = ["MOOX_MODE", "MOOX_PAY_DRIVER", "MOOX_ALLOW_SANDBOX_PAY", "NODE_ENV"];

function snapshotEnv(keys: string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const k of keys) out[k] = process.env[k];
  return out;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function sha256File(p: string): string {
  return createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

function insertUser(sqlite: ReturnType<typeof openDb>["sqlite"], id: string, email: string, now: number): void {
  sqlite.prepare("INSERT INTO user (id, name, email, role, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?)")
    .run(id, id, email, now, now);
}

test("G6 A-204 bootModeGate: atomic backup before purge, .bak contains pre-purge rows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moox-g6-mode-ok-"));
  const dbFile = path.join(dir, "main.db");
  const snap = snapshotEnv(MODE_ENV_KEYS);
  const { db, sqlite } = openDb(dbFile);
  try {
    migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
    const now = Date.now();
    insertUser(sqlite, "u-g6-a", "a@moox.test", now);
    insertUser(sqlite, "u-g6-b", "b@moox.test", now);
    sqlite.prepare("INSERT INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, 'pro', ?, ?, ?)")
      .run("u-g6-a", now + 86_400_000, now, now);
    setModeStamp(db, "local");

    process.env.MOOX_MODE = "production";
    const res = bootModeGate(db);
    assert.ok(res.purged !== null, "bootModeGate should purge local user data");
    assert.equal(res.purged.user, 2);
    assert.equal(userDataOverview(db).user, 0, "live user table cleared");
    assert.equal(userDataOverview(db).subscriptions, 0, "live subscriptions table cleared");
    assert.equal(readModeStamp(db), "production", "stamp updated to production");

    const bakPath = `${dbFile}.bak`;
    assert.ok(fs.existsSync(bakPath) && fs.statSync(bakPath).size > 0, ".bak snapshot exists and non-empty");
    const bakDb = new BetterSqliteCtor(bakPath, { readonly: true });
    try {
      const uRows = bakDb.prepare("SELECT id FROM user ORDER BY id").all() as Array<{ id: string }>;
      assert.deepEqual(uRows.map((r) => r.id), ["u-g6-a", "u-g6-b"], ".bak holds pre-purge user rows");
      const subRow = bakDb.prepare("SELECT count(*) AS n FROM subscriptions").get() as { n: number };
      assert.equal(subRow.n, 1, ".bak holds pre-purge subscription row");
    } finally {
      bakDb.close();
    }
    const leftovers = fs.readdirSync(dir).filter((f) => f.includes(".tmp-"));
    assert.deepEqual(leftovers, [], "no leftover temporary snapshot files");
  } finally {
    sqlite.close();
    restoreEnv(snap);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("G6 A-204 bootModeGate: backup failure aborts purge, keeps old .bak and user rows, memory db skips file backup", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moox-g6-mode-fail-"));
  const dbFile = path.join(dir, "main.db");
  const snap = snapshotEnv(MODE_ENV_KEYS);
  const { db, sqlite } = openDb(dbFile);
  try {
    migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
    const now = Date.now();
    insertUser(sqlite, "u-seed", "seed@moox.test", now);
    setModeStamp(db, "local");
    process.env.MOOX_MODE = "production";

    const first = bootModeGate(db);
    assert.ok(first.purged !== null, "initial run creates baseline backup");
    const bakPath = `${dbFile}.bak`;
    const oldHash = sha256File(bakPath);

    insertUser(sqlite, "u-keep-1", "keep1@moox.test", now);
    insertUser(sqlite, "u-keep-2", "keep2@moox.test", now);
    setModeStamp(db, "local");
    const beforeCount = userDataOverview(db).user;
    assert.equal(beforeCount, 2);

    assert.throws(
      () => bootModeGate(db, {
        vacuum: (_sql, tmpPath) => {
          fs.writeFileSync(tmpPath, "partial-snapshot");
          throw new Error("disk full simulated");
        },
      }),
      /备份失败/,
      "file DB backup failure must abort purge with explicit error",
    );

    assert.equal(sha256File(bakPath), oldHash, "old .bak bytes untouched after failed backup");
    assert.equal(userDataOverview(db).user, beforeCount, "user rows not purged when backup fails");
    assert.equal(readModeStamp(db), "local", "mode stamp remains local after aborted purge");
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), [], "partial tmp file cleaned up");
  } finally {
    sqlite.close();
    restoreEnv(snap);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const memSnap = snapshotEnv(MODE_ENV_KEYS);
  const mem = openDb(":memory:");
  try {
    migrate(mem.db, { migrationsFolder: path.join(serverDir, "migrations") });
    insertUser(mem.sqlite, "u-mem", "mem@moox.test", Date.now());
    setModeStamp(mem.db, "local");
    process.env.MOOX_MODE = "production";
    const r = bootModeGate(mem.db, {
      vacuum: () => { throw new Error("must not be called for memory db"); },
    });
    assert.ok(r.purged !== null, "memory db skips file backup and purges normally");
    assert.equal(readModeStamp(mem.db), "production");
  } finally {
    mem.sqlite.close();
    restoreEnv(memSnap);
  }
});

test("G6 A-205 SandboxGateway.createOrder: qrContent carries same #t= token as payUrl", () => {
  const gw = new SandboxGateway();
  const token = newSandboxToken().token;
  const res = gw.createOrder({
    orderId: "MXG6UNIT-01",
    amountCents: 990,
    channel: "wechat",
    publicOrigin: "https://pay.example.test/",
    sandboxToken: token,
  });
  assert.ok(res.payUrl.includes("#t="), "payUrl contains #t=");
  assert.ok(res.qrContent.includes("#t="), "qrContent contains #t=");
  const payToken = new URL(res.payUrl).hash ? new URLSearchParams(new URL(res.payUrl).hash.slice(1)).get("t") : null;
  const qrToken = new URL(res.qrContent).hash ? new URLSearchParams(new URL(res.qrContent).hash.slice(1)).get("t") : null;
  assert.ok(qrToken && qrToken.length > 0, "qrContent hash token non-empty");
  assert.equal(qrToken, payToken, "qrContent hash token equals payUrl hash token");
  assert.equal(qrToken, token, "hash token matches issued sandboxToken");
  assert.equal(res.payUrl, `https://pay.example.test/cashier/MXG6UNIT-01#t=${token}`);
  assert.equal(res.qrContent, `https://pay.example.test/cashier/MXG6UNIT-01?ch=wechat#t=${token}`);

  const noToken = gw.createOrder({
    orderId: "MXG6UNIT-02",
    amountCents: 990,
    channel: "alipay",
    publicOrigin: "https://pay.example.test",
  });
  assert.equal(noToken.payUrl, "https://pay.example.test/cashier/MXG6UNIT-02");
  assert.equal(noToken.qrContent, "https://pay.example.test/cashier/MXG6UNIT-02?ch=alipay");
});

test("G6 orders.ts replayExistingOrder: idempotent replay payUrl/qrContent both carry fresh ticket token and channel", async () => {
  const snap = snapshotEnv(MODE_ENV_KEYS);
  const { db, sqlite } = openDb(":memory:");
  try {
    process.env.NODE_ENV = "test";
    process.env.MOOX_MODE = "local";
    process.env.MOOX_PAY_DRIVER = "sandbox";
    process.env.MOOX_ALLOW_SANDBOX_PAY = "1";
    migrate(db, { migrationsFolder: path.join(serverDir, "migrations") });
    const now = Date.now();
    insertUser(sqlite, "u-g6-idem", "idem@moox.test", now);
    sqlite.prepare("INSERT INTO subscriptions (user_id, plan, period_end, created_at, updated_at) VALUES (?, 'pro', ?, ?, ?)")
      .run("u-g6-idem", now + 86_400_000, now, now);

    const runtime = {
      plans: { pro: { name: "Pro", price: { month: 99, year: 999 }, publicSale: true, entitlements: {} } },
      payChannels: ["wechat", "alipay"],
    } as unknown as Parameters<typeof createOrder>[1];
    const gateway = new SandboxGateway();
    const baseCtx = {
      userId: "u-g6-idem", actorEmail: "idem@moox.test",
      input: { plan: "pro", period: "month", channel: "wechat", clientRequestId: "g6-idem-req-001" },
      publicOrigin: "https://pay.example.test", beta: false,
    };
    const r1 = await createOrder(db, runtime, gateway, baseCtx);
    const r2 = await createOrder(db, runtime, gateway, baseCtx);
    assert.ok(r1.ok, `first createOrder failed: ${JSON.stringify(r1)}`);
    assert.ok(r2.ok, `replay createOrder failed: ${JSON.stringify(r2)}`);
    assert.equal(r2.idempotent, true, "second call is idempotent replay");
    assert.equal(r2.order.id, r1.order.id, "idempotent replay keeps same order id");
    assert.ok(r2.sandboxToken && r2.sandboxToken.length > 0, "replay issues non-empty sandboxToken");

    const uPay = new URL(r2.order.payUrl);
    const uQr = new URL(r2.order.qrContent);
    assert.equal(uQr.pathname, `/cashier/${r2.order.id}`);
    assert.equal(uQr.searchParams.get("ch"), "wechat");
    const payT = new URLSearchParams(uPay.hash.slice(1)).get("t");
    const qrT = new URLSearchParams(uQr.hash.slice(1)).get("t");
    assert.equal(payT, r2.sandboxToken, "payUrl #t equals replay sandboxToken");
    assert.equal(qrT, r2.sandboxToken, "qrContent #t equals replay sandboxToken");
  } finally {
    try { sqlite.close(); } catch { /* ignore */ }
    restoreEnv(snap);
  }
});
