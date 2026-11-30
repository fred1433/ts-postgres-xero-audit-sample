// R2 (suspicion examined, refuted). "Two orders can both take the last unit."
// Two real Postgres connections are held at a barrier just before they reserve, then released together.
import pg from 'pg';
import { afterEach, expect, it } from 'vitest';
import { SKU, WAREHOUSE, fresh, trace } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

function barrier(n: number) {
  let waiting = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  return async () => {
    if (++waiting === n) open();
    await gate;
  };
}

/** Wraps the pool so every connection stops at the barrier right before its first stock UPDATE. */
function withBarrier(pool: pg.Pool, wait: () => Promise<void>): pg.Pool {
  const connect = pool.connect.bind(pool);
  (pool as any).connect = async (...cb: any[]) => {
    if (cb.length) return (connect as any)(...cb); // pool.query() uses the callback form; leave it alone
    const client = await connect();
    const query = client.query.bind(client);
    let held = false;
    (client as any).query = async (...args: any[]) => {
      if (!held && typeof args[0] === 'string' && /UPDATE stock/i.test(args[0])) {
        held = true;
        await wait();
      }
      return (query as any)(...args);
    };
    return client;
  };
  return pool;
}

const stockRow = async () => (await env.pool.query('SELECT on_hand, reserved FROM stock WHERE sku = $1', [SKU])).rows[0];

it('two orders for the last unit: exactly one is accepted', async () => {
  env = await fresh({ onHand: 1 });
  const before = await stockRow();
  const ledger = new env.mod.Ledger(withBarrier(env.pool, barrier(2)), new env.mod.XeroClient({ baseUrl: 'https://api.xero.com', fetch: env.sim.fetch }));
  const line = { sku: SKU, warehouse: WAREHOUSE, qty: 1, unitPriceExGstCents: 477500 };
  const results = await Promise.allSettled([ledger.placeOrder('CUST-A', [line]), ledger.placeOrder('CUST-B', [line])]);
  const after = await stockRow();
  await trace('R2', { before, after, accepted: results.filter((r) => r.status === 'fulfilled').length });
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(after).toEqual({ on_hand: 1, reserved: 1 });
});

async function naiveReserve(wait: () => Promise<void>) {
  const c = await env.pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query('SELECT on_hand - reserved AS free FROM stock WHERE sku = $1', [SKU]);
    await wait();
    if (rows[0].free < 1) throw new Error('Insufficient stock');
    await c.query('UPDATE stock SET reserved = reserved + 1 WHERE sku = $1', [SKU]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

it('the barrier has teeth: a read-then-write reservation passes the check twice; only the schema CHECK stops it', async () => {
  env = await fresh({ onHand: 1 });
  let wait = barrier(2);
  const withCheck = await Promise.allSettled([naiveReserve(wait), naiveReserve(wait)]);
  expect(withCheck.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect((withCheck.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.code).toBe('23514'); // check_violation

  // Same interleaving without the CHECK constraint: both reservations go through.
  await env.pool.query('UPDATE stock SET reserved = 0');
  const { rows } = await env.pool.query("SELECT conname FROM pg_constraint WHERE conrelid = 'stock'::regclass AND contype = 'c'");
  for (const r of rows) await env.pool.query(`ALTER TABLE stock DROP CONSTRAINT ${r.conname}`);
  wait = barrier(2);
  const withoutCheck = await Promise.allSettled([naiveReserve(wait), naiveReserve(wait)]);
  const after = await stockRow();
  await trace('R2-teeth', { accepted: withoutCheck.filter((r) => r.status === 'fulfilled').length, after });
  expect(withoutCheck.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
  expect(after).toEqual({ on_hand: 1, reserved: 2 });
});
