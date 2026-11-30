// Audit harness. Loads the ledger module from LEDGER_ROOT (default: this checkout),
// gives each test its own Postgres schema and its own simulated Xero.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { XeroSim } from '../sim/xero-sim.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(process.env.LEDGER_ROOT ?? path.join(here, '..'));
export const LABEL = process.env.LEDGER_LABEL ?? 'working-tree';
export const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55432/postgres';

// Synthetic sale: one kit at $4,775.00 ex GST ($5,252.50 inc GST), from warehouse WH-1.
export const SKU = 'MH-2000';
export const UNIT_EX_GST_CENTS = 477500;
export const WAREHOUSE = 'WH-1';

export const MIN = 60 * 1000;

export async function fresh(opts: { max?: number; onHand?: number; timeoutMs?: number; timeZone?: string } = {}) {
  const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'index.ts')).href);
  const schema = 'audit_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.end();
  // The database session time zone is a server setting the module does not control (F4).
  const options = '-c search_path=' + schema + (opts.timeZone ? ' -c TimeZone=' + opts.timeZone : '');
  const pool = new pg.Pool({ connectionString: DATABASE_URL, options, max: opts.max ?? 10 });
  await pool.query(await readFile(path.join(ROOT, 'sql', 'schema.sql'), 'utf8'));
  await pool.query('INSERT INTO stock (sku, warehouse, on_hand, reserved) VALUES ($1, $2, $3, 0)', [SKU, WAREHOUSE, opts.onHand ?? 5]);
  const sim = new XeroSim();
  const client = () => new mod.XeroClient({ baseUrl: 'https://api.xero.com', fetch: sim.fetch, timeoutMs: opts.timeoutMs ?? 1000 });
  const ledger = new mod.Ledger(pool, client());
  return {
    mod,
    schema,
    pool,
    sim,
    ledger,
    /** A second worker: new pool, new client, same database and same Xero (same process, nothing is killed). */
    worker: () => new mod.Ledger(new pg.Pool({ connectionString: DATABASE_URL, options }), client()),
    order: async (qty = 1) => ledger.placeOrder('CUST-0001', [{ sku: SKU, warehouse: WAREHOUSE, qty, unitPriceExGstCents: UNIT_EX_GST_CENTS }]),
    local: async (id: string) => (await pool.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0],
    done: async () => {
      sim.releaseHung();
      await pool.end().catch(() => {});
      const a = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
      await a.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE').catch(() => {});
      await a.end();
    },
  };
}

export const cents = (n: number) => Math.round(n * 100);

/** Writes what the test observed, so the report quotes test output rather than hand-typed numbers. */
export async function trace(id: string, data: unknown) {
  const dir = path.join(here, 'out');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${id}.${LABEL}.json`), JSON.stringify(data, null, 2));
}

/** Resolves to 'timeout' if p has not settled after ms. */
export function within<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))]);
}

/**
 * Fault on the database side: the next COMMIT sent after a statement matching `after` is applied by Postgres,
 * then the connection drops before the reply reaches the module. The caller sees an error although the
 * transaction is committed, which is what a network cut or a failover at that instant looks like.
 */
export function loseCommitReply(pool: pg.Pool, after: RegExp) {
  let armed = true;
  const connect = pool.connect.bind(pool);
  (pool as any).connect = async (...cb: any[]) => {
    if (cb.length) return (connect as any)(...cb); // pool.query() uses the callback form; leave it alone
    const client = await connect();
    const query = client.query.bind(client);
    let seen = false;
    let dead = false;
    (client as any).query = async (...args: any[]) => {
      if (dead) throw new Error('Connection terminated unexpectedly (simulated)');
      const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text;
      const result = await (query as any)(...args);
      if (armed && typeof sql === 'string') {
        if (after.test(sql)) seen = true;
        else if (seen && /^\s*COMMIT\b/i.test(sql)) {
          armed = false;
          dead = true;
          throw new Error('Connection terminated unexpectedly (simulated: COMMIT applied, reply lost)');
        }
      }
      return result;
    };
    return client;
  };
}

/** The hour in Melbourne right now (0-23). */
export function melbourneHour(at = new Date()) {
  return Number(new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', hour: 'numeric', hourCycle: 'h23' }).format(at));
}
