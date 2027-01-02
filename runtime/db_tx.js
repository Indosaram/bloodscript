// Transactional Outbox and Idempotency primitives backed by the active BloodScript Db service.
// Works seamlessly inside and outside Db.transaction on SQLite, Postgres, and D1.
import { Fail, None, trap } from "./core.js";

const Some = (x) => ({ tag: 1, _0: x });
const DbErrorConstraint = (msg) => ({ tag: 0, _0: String(msg) });
const DbErrorFailed = (msg) => ({ tag: 6, _0: String(msg) });

const DbNull = { tag: 0 };
const DbInt = (n) => ({ tag: 2, _0: typeof n === "bigint" ? n : BigInt(Math.trunc(Number(n))) });
const DbText = (s) => ({ tag: 4, _0: String(s) });

const ROW_RAW = Symbol.for("bls.dbRowRaw");

function unwrapOpt(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "object" && "tag" in v) return v.tag === 1 ? v._0 : undefined;
  return v;
}

function requireDb(ctx) {
  const db = ctx?.std$Db;
  if (!db || typeof db.query !== "function" || typeof db.execute !== "function") {
    trap("db", "Outbox/Idempotency require a configured Db service");
  }
  return db;
}

function nowMs(ctx) {
  const clk = ctx?.std$Clock;
  if (clk && typeof clk.now_unix_ms === "function") {
    const v = clk.now_unix_ms();
    return typeof v === "bigint" ? v : BigInt(Math.trunc(Number(v)));
  }
  if (clk && typeof clk.now_ms === "function") {
    return BigInt(Math.trunc(Number(clk.now_ms())));
  }
  return BigInt(Date.now());
}

function readCol(row, col) {
  if (!row || typeof row !== "object") return undefined;
  const src = ROW_RAW in row ? row[ROW_RAW] : row;
  if (!src || typeof src !== "object") return undefined;
  return src instanceof Map ? src.get(col) : src[col];
}

function toBigIntVal(v, fallback = 0n) {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isFinite(v)) return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
  return fallback;
}

function toInt32Val(v, fallback = 0) {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return fallback;
}

function isConstraintError(err) {
  if (err instanceof Fail && err.value && err.value.tag === 0) return true;
  const msg = String(err?.message ?? err?.value?._0 ?? "").toLowerCase();
  return msg.includes("unique") || msg.includes("constraint") || msg.includes("duplicate") || msg.includes("primary key");
}

function isPostgres(db) {
  return db?.dialect === "postgres";
}

function isInTx(db) {
  return typeof db?.stats === "function" ? (db.stats()?.txDepth ?? 0) > 0 : false;
}

async function runAtomic(ctx, db, fn) {
  if (typeof db.transaction === "function" && !isInTx(db)) {
    try {
      return await db.transaction(ctx, fn);
    } catch (err) {
      // D1 disables interactive transactions by default; fall back to direct execution only for that case.
      const msg = String(err?.value?._0 ?? err?.message ?? "");
      if (msg.includes("D1 does not support interactive transactions")) {
        return await fn(ctx);
      }
      throw err;
    }
  }
  return await fn(ctx);
}

// ============================================================================
// 1. Transactional Outbox
// ============================================================================

export async function Outbox_init(ctx) {
  const db = requireDb(ctx);
  const idCol = isPostgres(db) ? "BIGSERIAL PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT";
  await db.execute(
    `CREATE TABLE IF NOT EXISTS _bls_outbox (
      id ${idCol},
      topic TEXT NOT NULL,
      payload TEXT NOT NULL,
      dedup_key TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at_ms BIGINT NOT NULL,
      lease_until_ms BIGINT NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      created_at_ms BIGINT NOT NULL,
      sent_at_ms BIGINT NOT NULL DEFAULT 0
    )`,
    [],
  );
  await db.execute(
    "CREATE INDEX IF NOT EXISTS _bls_outbox_due_idx ON _bls_outbox (status, available_at_ms, id)",
    [],
  );
}

export async function Outbox_enqueue(ctx, topic, payload, dedupKeyOpt = None) {
  const db = requireDb(ctx);
  const now = nowMs(ctx);
  const dedup = unwrapOpt(dedupKeyOpt);
  const hasDedup = dedup !== undefined && String(dedup).length > 0;
  const dedupParam = hasDedup ? DbText(String(dedup)) : DbNull;

  const conflictClause = hasDedup ? " ON CONFLICT (dedup_key) DO NOTHING" : "";
  const insertSql = isPostgres(db)
    ? `INSERT INTO _bls_outbox (topic, payload, dedup_key, status, attempts, available_at_ms, lease_until_ms, last_error, created_at_ms, sent_at_ms) VALUES (?, ?, ?, 'pending', 0, ?, 0, '', ?, 0)${conflictClause} RETURNING id`
    : `INSERT INTO _bls_outbox (topic, payload, dedup_key, status, attempts, available_at_ms, lease_until_ms, last_error, created_at_ms, sent_at_ms) VALUES (?, ?, ?, 'pending', 0, ?, 0, '', ?, 0)${conflictClause}`;

  if (isPostgres(db)) {
    const rows = await db.query(insertSql, [DbText(topic), DbText(payload), dedupParam, DbInt(now), DbInt(now)]);
    if (Array.isArray(rows) && rows.length > 0) return toBigIntVal(readCol(rows[0], "id"));
    if (hasDedup) {
      const existing = await db.query("SELECT id FROM _bls_outbox WHERE dedup_key = ? LIMIT 1", [dedupParam]);
      if (Array.isArray(existing) && existing.length > 0) return toBigIntVal(readCol(existing[0], "id"));
    }
    return 0n;
  }
  const res = await db.execute(insertSql, [DbText(topic), DbText(payload), dedupParam, DbInt(now), DbInt(now)]);
  if (toBigIntVal(res?.rows_affected) > 0n) {
    const lastId = unwrapOpt(res?.last_insert_id);
    if (lastId !== undefined) return toBigIntVal(lastId);
  }
  if (hasDedup) {
    const existing = await db.query("SELECT id FROM _bls_outbox WHERE dedup_key = ? LIMIT 1", [dedupParam]);
    if (Array.isArray(existing) && existing.length > 0) return toBigIntVal(readCol(existing[0], "id"));
  }
  return 0n;
}

export async function Outbox_claim(ctx, limit = 20, leaseMs = 30000) {
  const db = requireDb(ctx);
  const safeLimit = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 20)));
  const safeLease = BigInt(Math.max(1, Math.trunc(Number(leaseMs) || 30000)));
  const now = nowMs(ctx);
  const leaseUntil = now + safeLease;

  return await runAtomic(ctx, db, async (txCtx) => {
    const txDb = txCtx?.std$Db ?? db;
    // Reclaim any processing events whose worker crashed before ack and whose lease expired.
    const rows = await txDb.query(
      `SELECT id, topic, payload, dedup_key, attempts, created_at_ms
       FROM _bls_outbox
       WHERE (status = 'pending' AND available_at_ms <= ?)
          OR (status = 'processing' AND lease_until_ms <= ?)
       ORDER BY id ASC
       LIMIT ?`,
      [DbInt(now), DbInt(now), DbInt(safeLimit)],
    );
    if (!Array.isArray(rows) || rows.length === 0) return [];

    const claimed = [];
    for (const row of rows) {
      const id = toBigIntVal(readCol(row, "id"));
      const upd = await txDb.execute(
        `UPDATE _bls_outbox
         SET status = 'processing', attempts = attempts + 1, lease_until_ms = ?
         WHERE id = ?
           AND ((status = 'pending' AND available_at_ms <= ?)
             OR (status = 'processing' AND lease_until_ms <= ?))`,
        [DbInt(leaseUntil), DbInt(id), DbInt(now), DbInt(now)],
      );
      if (toBigIntVal(upd?.rows_affected) > 0n) {
        const rawDedup = readCol(row, "dedup_key");
        claimed.push({
          id,
          topic: String(readCol(row, "topic") ?? ""),
          payload: String(readCol(row, "payload") ?? ""),
          dedup_key: rawDedup === null || rawDedup === undefined ? None : Some(String(rawDedup)),
          attempts: toInt32Val(readCol(row, "attempts")) + 1,
          created_at_ms: toBigIntVal(readCol(row, "created_at_ms")),
        });
      }
    }
    return claimed;
  });
}

export async function Outbox_ack(ctx, id) {
  const db = requireDb(ctx);
  const now = nowMs(ctx);
  await db.execute(
    "UPDATE _bls_outbox SET status = 'sent', lease_until_ms = 0, sent_at_ms = ? WHERE id = ?",
    [DbInt(now), DbInt(id)],
  );
}

export async function Outbox_fail_retry(ctx, id, error, retryAfterMs = 5000, maxAttempts = 10) {
  const db = requireDb(ctx);
  const now = nowMs(ctx);
  const delay = BigInt(Math.max(0, Math.trunc(Number(retryAfterMs) || 0)));
  const maxAtt = Math.max(1, Math.trunc(Number(maxAttempts) || 10));
  const nextAt = now + delay;
  const errStr = String(error ?? "");

  await db.execute(
    `UPDATE _bls_outbox
     SET status = CASE WHEN attempts >= ? THEN 'dead' ELSE 'pending' END,
         available_at_ms = ?,
         lease_until_ms = 0,
         last_error = ?
     WHERE id = ?`,
    [DbInt(maxAtt), DbInt(nextAt), DbText(errStr), DbInt(id)],
  );
}

export async function Outbox_pending_count(ctx) {
  const db = requireDb(ctx);
  const rows = await db.query(
    "SELECT COUNT(*) AS cnt FROM _bls_outbox WHERE status = 'pending' OR status = 'processing'",
    [],
  );
  if (!Array.isArray(rows) || rows.length === 0) return 0n;
  return toBigIntVal(readCol(rows[0], "cnt"));
}

// ============================================================================
// 2. Idempotency Guard
// ============================================================================

const IdemFresh = { tag: 0 };
const IdemCompleted = (resp) => ({ tag: 1, _0: String(resp) });
const IdemInProgress = { tag: 2 };

export async function Idempotency_init(ctx) {
  const db = requireDb(ctx);
  await db.execute(
    `CREATE TABLE IF NOT EXISTS _bls_idempotency (
      idem_key TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      response TEXT NOT NULL DEFAULT '',
      expires_at_ms BIGINT NOT NULL,
      created_at_ms BIGINT NOT NULL
    )`,
    [],
  );
}

export async function Idempotency_begin(ctx, key, ttlMs = 86400000) {
  const db = requireDb(ctx);
  const k = String(key ?? "");
  if (!k) throw new Fail(DbErrorFailed("idempotency key must not be empty"));
  const now = nowMs(ctx);
  const expiresAt = now + BigInt(Math.max(1, Math.trunc(Number(ttlMs) || 86400000)));

  return await runAtomic(ctx, db, async (txCtx) => {
    const txDb = txCtx?.std$Db ?? db;
    // Clean up an expired entry for the same key so callers can reuse keys after TTL.
    await txDb.execute(
      "DELETE FROM _bls_idempotency WHERE idem_key = ? AND expires_at_ms <= ?",
      [DbText(k), DbInt(now)],
    );
    const existing = await txDb.query(
      "SELECT status, response FROM _bls_idempotency WHERE idem_key = ? LIMIT 1",
      [DbText(k)],
    );
    if (Array.isArray(existing) && existing.length > 0) {
      const st = String(readCol(existing[0], "status") ?? "");
      if (st === "completed") {
        return IdemCompleted(String(readCol(existing[0], "response") ?? ""));
      }
      return IdemInProgress;
    }
    const ins = await txDb.execute(
      "INSERT INTO _bls_idempotency (idem_key, status, response, expires_at_ms, created_at_ms) VALUES (?, 'in_progress', '', ?, ?) ON CONFLICT (idem_key) DO NOTHING",
      [DbText(k), DbInt(expiresAt), DbInt(now)],
    );
    if (toBigIntVal(ins?.rows_affected) > 0n) {
      return IdemFresh;
    }
    const raceRows = await txDb.query(
      "SELECT status, response FROM _bls_idempotency WHERE idem_key = ? LIMIT 1",
      [DbText(k)],
    );
    if (Array.isArray(raceRows) && raceRows.length > 0) {
      const st = String(readCol(raceRows[0], "status") ?? "");
      return st === "completed"
        ? IdemCompleted(String(readCol(raceRows[0], "response") ?? ""))
        : IdemInProgress;
    }
    return IdemInProgress;
  });
}

export async function Idempotency_complete(ctx, key, response) {
  const db = requireDb(ctx);
  await db.execute(
    "UPDATE _bls_idempotency SET status = 'completed', response = ? WHERE idem_key = ?",
    [DbText(String(response ?? "")), DbText(String(key ?? ""))],
  );
}

export async function Idempotency_abort(ctx, key) {
  const db = requireDb(ctx);
  await db.execute(
    "DELETE FROM _bls_idempotency WHERE idem_key = ? AND status = 'in_progress'",
    [DbText(String(key ?? ""))],
  );
}

export async function Idempotency_once(ctx, key, work, ttlMs = 86400000) {
  const st = await Idempotency_begin(ctx, key, ttlMs);
  if (st.tag === 1) return st._0;
  if (st.tag === 2) {
    throw new Fail(DbErrorConstraint(`idempotency key "${String(key)}" is already in progress`));
  }
  try {
    const out = await work(ctx);
    const resStr = String(out ?? "");
    await Idempotency_complete(ctx, key, resStr);
    return resStr;
  } catch (err) {
    try {
      await Idempotency_abort(ctx, key);
    } catch {}
    throw err;
  }
}
