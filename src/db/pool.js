import mysql from 'mysql2/promise';
import { env } from '../config/env.js';

// [D1] Every connection runs with time_zone='+00:00' so DEFAULT CURRENT_TIMESTAMP
// columns are genuinely UTC regardless of the OS timezone.
export const pool = mysql.createPool({
  ...env.db,
  waitForConnections: true,
  connectionLimit: 10,
  charset: 'utf8mb4_unicode_ci',
  timezone: 'Z',
  dateStrings: false,
  supportBigNumbers: true,
});

pool.pool.on('connection', (conn) => {
  conn.query("SET time_zone = '+00:00'");
});

export async function query(sql, params) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

// Runs fn inside a transaction; rolls back on throw.
// Run fn while holding a MySQL named lock (GET_LOCK) — serialises one piece of work
// across requests AND across server processes. Waits up to waitSec for the lock.
// Returns { locked: false } when it could not be taken, else { locked: true, value }.
// The lock lives on a dedicated connection; fn uses the pool as usual.
export async function withNamedLock(name, waitSec, fn) {
  const conn = await pool.getConnection();
  let broken = false;
  try {
    const [[r]] = await conn.query('SELECT GET_LOCK(?, ?) AS ok', [String(name).slice(0, 64), waitSec]);
    if (Number(r?.ok) !== 1) return { locked: false };
    try {
      return { locked: true, value: await fn() };
    } finally {
      // A connection that cannot release must not go back to the pool holding the lock.
      await conn.query('SELECT RELEASE_LOCK(?)', [String(name).slice(0, 64)]).catch(() => { broken = true; });
    }
  } finally {
    if (broken) conn.destroy(); else conn.release();
  }
}

export async function withTransaction(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

// Live pool figures for the admin DB page. mysql2 keeps these on private
// fields — this is the ONE place that knows their names.
export function poolStats() {
  const p = pool.pool;
  const open = p?._allConnections?.length;
  const idle = p?._freeConnections?.length;
  return {
    limit: p?.config?.connectionLimit ?? null,
    open: typeof open === 'number' ? open : null,
    idle: typeof idle === 'number' ? idle : null,
    waiting: p?._connectionQueue?.length ?? null,
  };
}
