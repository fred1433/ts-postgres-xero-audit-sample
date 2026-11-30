// X1. Day-one reconciliation query against an external inventory system snapshot (assumed schema, synthetic rows).
// Case: the external system reports 3 on hand, 1 allocated, 2 available; the import wrote "available" as on hand.
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { DATABASE_URL, trace } from './harness.js';

const schema = 'x1_' + randomUUID().replaceAll('-', '');
const pool = new pg.Pool({ connectionString: DATABASE_URL, options: '-c search_path=' + schema, max: 1 });
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});

it('flags the line where available stock was imported as on-hand stock', async () => {
  await pool.query(`CREATE SCHEMA ${schema}`);
  await pool.query(`CREATE TABLE stock (sku text, warehouse text, on_hand int, reserved int)`);
  await pool.query(`CREATE TABLE external_stock_snapshot (product_code text, warehouse_code text, qty_on_hand numeric, allocated_qty numeric, available_qty numeric)`);
  await pool.query(`INSERT INTO stock VALUES ('MH-2000','WH-1',2,1), ('LUG-A','WH-1',10,0)`);
  await pool.query(`INSERT INTO external_stock_snapshot VALUES ('MH-2000','WH-1',3,1,2), ('LUG-A','WH-1',10,0,10)`);
  const { rows } = await pool.query(`
    SELECT s.sku, s.warehouse, s.on_hand AS ledger_on_hand, x.qty_on_hand, x.allocated_qty, x.available_qty
    FROM stock s
    JOIN external_stock_snapshot x ON x.product_code = s.sku AND x.warehouse_code = s.warehouse
    WHERE s.on_hand <> x.qty_on_hand OR s.reserved <> x.allocated_qty`);
  await trace('X1', { rows });
  expect(rows).toHaveLength(1);
  expect(rows[0].sku).toBe('MH-2000');
});
