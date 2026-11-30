// X1. Day-one reconciliation queries, run on synthetic rows (assumed schema).
// Both use a FULL JOIN: a row that exists on one side only is a difference too, and an inner join hides it.
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DATABASE_URL, trace } from './harness.js';

const schema = 'x1_' + randomUUID().replaceAll('-', '');
const pool = new pg.Pool({ connectionString: DATABASE_URL, options: '-c search_path=' + schema, max: 1 });
beforeAll(async () => {
  await pool.query(`CREATE SCHEMA ${schema}`);
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});

// Same text as on the page and in the report.
export const STOCK_QUERY = `
SELECT coalesce(s.sku, x.product_code) AS sku, coalesce(s.warehouse, x.warehouse_code) AS warehouse,
       s.on_hand AS ledger_on_hand, s.reserved AS ledger_reserved,
       x.qty_on_hand, x.allocated_qty, x.available_qty
FROM stock s
FULL JOIN external_stock_snapshot x
  ON x.product_code = s.sku AND x.warehouse_code = s.warehouse
WHERE s.sku IS NULL OR x.product_code IS NULL
   OR s.on_hand <> x.qty_on_hand OR s.reserved <> x.allocated_qty
ORDER BY 1, 2`;

export const PAYMENTS_QUERY = `
SELECT coalesce(o.id::text, x.invoice_id) AS ref, o.amount_paid_cents AS local_paid_cents, x.xero_paid_cents
FROM orders o
FULL JOIN (SELECT invoice_id, sum(amount_cents) AS xero_paid_cents
           FROM xero_payments GROUP BY invoice_id) x
  ON x.invoice_id = o.xero_invoice_id
WHERE coalesce(x.xero_paid_cents, 0) <> coalesce(o.amount_paid_cents, 0)
ORDER BY 1`;

it('stock: flags available stock imported as on hand, and a product present on one side only', async () => {
  await pool.query(`CREATE TABLE stock (sku text, warehouse text, on_hand int, reserved int)`);
  await pool.query(`CREATE TABLE external_stock_snapshot (product_code text, warehouse_code text, qty_on_hand numeric, allocated_qty numeric, available_qty numeric)`);
  // MH-2000: 3 on hand, 1 allocated, 2 available, imported as "2 on hand". LUG-B: in the external system, never imported.
  await pool.query(`INSERT INTO stock VALUES ('MH-2000','WH-1',2,1), ('LUG-A','WH-1',10,0)`);
  await pool.query(`INSERT INTO external_stock_snapshot VALUES ('MH-2000','WH-1',3,1,2), ('LUG-A','WH-1',10,0,10), ('LUG-B','WH-2',4,0,4)`);
  const { rows } = await pool.query(STOCK_QUERY);
  await trace('X1', { rows });
  expect(rows.map((r) => r.sku)).toEqual(['LUG-B', 'MH-2000']);
});

it('payments: flags an order paid locally with no payment in Xero, and a Xero payment on no known order', async () => {
  await pool.query(`CREATE TABLE orders (id uuid, xero_invoice_id text, amount_paid_cents bigint)`);
  await pool.query(`CREATE TABLE xero_payments (invoice_id text, amount_cents bigint)`);
  await pool.query(`INSERT INTO orders VALUES
    ('00000000-0000-4000-8000-000000000001','INV-A',262625),
    ('00000000-0000-4000-8000-000000000002','INV-B',100000),
    ('00000000-0000-4000-8000-000000000003',NULL,0)`);
  await pool.query(`INSERT INTO xero_payments VALUES ('INV-A',262625), ('INV-Z',5000)`);
  const { rows } = await pool.query(PAYMENTS_QUERY);
  await trace('X2', { rows });
  expect(rows.map((r) => r.ref)).toEqual(['00000000-0000-4000-8000-000000000002', 'INV-Z']);
});
