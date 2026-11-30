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

export async function fresh(opts: { max?: number; onHand?: number; timeoutMs?: number } = {}) {
  const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'index.ts')).href);
  const schema = 'audit_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.end();
  const pool = new pg.Pool({ connectionString: DATABASE_URL, options: '-c search_path=' + schema, max: opts.max ?? 10 });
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
    /** A second worker process: new pool, new client, same database and same Xero. */
    restart: () => new mod.Ledger(new pg.Pool({ connectionString: DATABASE_URL, options: '-c search_path=' + schema }), client()),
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
