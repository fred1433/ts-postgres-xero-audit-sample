import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { XeroClient } from './xero.js';
export { XeroClient };

export interface OrderLine {
  sku: string;
  warehouse: string;
  qty: number;
  unitPriceExGstCents: number;
}

function cents(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid Xero amount');
  const rounded = Math.round(value * 100);
  if (!Number.isSafeInteger(rounded) || rounded < 0) throw new Error('Invalid Xero amount');
  return rounded;
}

export class Ledger {
  constructor(private readonly pool: Pool, private readonly xero: XeroClient,
    private readonly accounts = {sales: '200', bank: '090'},
    // Business dates (invoice, payment) are this zone's calendar date, not the database session's.
    private readonly timeZone = 'Australia/Melbourne') {}

  private async transaction<T>(work: (db: PoolClient) => Promise<T>, connection?: PoolClient) {
    const db = connection ?? await this.pool.connect();
    try {
      await db.query('BEGIN');
      const result = await work(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      if (!connection) db.release();
    }
  }

  private async lockOrder(db: PoolClient, id: string) {
    const {rows} = await db.query('SELECT *, created_on::text AS invoice_date FROM orders WHERE id=$1 FOR UPDATE', [id]);
    if (!rows.length) throw new Error('Unknown order');
    return rows[0];
  }

  private async quantities(db: PoolClient, id: string) {
    return (await db.query(`SELECT sku, warehouse, sum(qty) AS qty FROM order_lines
      WHERE order_id=$1 GROUP BY sku, warehouse ORDER BY sku, warehouse`, [id])).rows;
  }

  async placeOrder(customerId: string, lines: OrderLine[]) {
    if (!customerId || !lines.length || lines.some(line => !line.sku || !line.warehouse ||
      !Number.isSafeInteger(line.qty) || line.qty <= 0 ||
      !Number.isSafeInteger(line.unitPriceExGstCents) || line.unitPriceExGstCents < 0)) throw new Error('Invalid order');
    return this.transaction(async db => {
      const id = randomUUID();
      await db.query('INSERT INTO orders(id, customer_id, created_on) VALUES ($1,$2,(now() AT TIME ZONE $3)::date)',
        [id, customerId, this.timeZone]);
      // Reserve before inserting FK references so concurrent orders never upgrade shared row locks.
      const sorted = [...lines].sort((a,b) => compare(a.sku,b.sku) || compare(a.warehouse,b.warehouse));
      for (const line of sorted) {
        const result = await db.query(`UPDATE stock SET reserved=reserved+$3
          WHERE sku=$1 AND warehouse=$2 AND on_hand-reserved >= $3`, [line.sku,line.warehouse,line.qty]);
        if (!result.rowCount) throw new Error('Insufficient stock');
      }
      for (const [i,line] of lines.entries()) {
        await db.query('INSERT INTO order_lines VALUES ($1,$2,$3,$4,$5,$6)',
          [id,i,line.sku,line.warehouse,line.qty,line.unitPriceExGstCents]);
      }
      return id;
    });
  }

  async shipOrder(id: string) {
    await this.transaction(async db => {
      if ((await this.lockOrder(db,id)).shipped) return;
      const quantities = await this.quantities(db,id);
      quantities.sort((a,b) => compare(a.sku,b.sku) || compare(a.warehouse,b.warehouse));
      for (const line of quantities) {
        await db.query('UPDATE stock SET on_hand=on_hand-$3, reserved=reserved-$3 WHERE sku=$1 AND warehouse=$2',
          [line.sku,line.warehouse,line.qty]);
      }
      await db.query('UPDATE orders SET shipped=true WHERE id=$1',[id]);
    });
  }

  /** Runs work on one connection holding the per-order advisory lock, outside any transaction. */
  private async exclusive<T>(id: string, work: (connection: PoolClient) => Promise<T>) {
    const connection = await this.pool.connect();
    let unlocked = false;
    try {
      await connection.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [id]);
      const result = await work(connection);
      await connection.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [id]);
      unlocked = true;
      return result;
    } finally {
      // Destroying a failed connection ends its session and so releases the advisory lock. If the network is cut,
      // the server releases it only once it notices the dead session (TCP keepalive); see "Limit of the fix", F3.
      connection.release(!unlocked);
    }
  }

  async invoiceOrder(id: string): Promise<string> {
    return this.exclusive(id, async connection => {
      // Read without a transaction: no row lock is held while Xero is called.
      const {rows: [order]} = await connection.query('SELECT *, created_on::text AS invoice_date FROM orders WHERE id=$1', [id]);
      if (!order) throw new Error('Unknown order');
      if (order.xero_invoice_id) return order.xero_invoice_id;
      const {rows} = await connection.query('SELECT * FROM order_lines WHERE order_id=$1 ORDER BY position',[id]);
      const invoice = await this.xero.invoice(id,order.customer_id,order.invoice_date,rows.map(line => ({
        Description: line.sku, Quantity: line.qty, UnitAmount: line.unit_price_ex_gst_cents / 100,
        AccountCode: this.accounts.sales, TaxType: 'OUTPUT',
      })));
      if (!invoice?.InvoiceID || !['AUTHORISED','PAID'].includes(invoice.Status)) throw new Error('Invalid Xero invoice');
      await connection.query(`UPDATE orders SET xero_invoice_id=$2,status=$3,subtotal_cents=$4,tax_cents=$5,
        total_cents=$6,amount_due_cents=$7,amount_paid_cents=$8 WHERE id=$1`,
        [id,invoice.InvoiceID,invoice.Status,cents(invoice.SubTotal),cents(invoice.TotalTax),cents(invoice.Total),
          cents(invoice.AmountDue),cents(invoice.AmountPaid ?? 0)]);
      return invoice.InvoiceID;
    });
  }

  /**
   * `operationId` is the caller's stable id for this payment (the scheduler's job id): the same job retried
   * passes the same id. It is the Xero Reference and the local record of a finished settlement, so a retry
   * never posts twice, even when the reply to the local COMMIT was lost.
   */
  recordPayment(id: string, amountCents: number, operationId: string) { return this.settle(id, amountCents, 'payment', operationId); }
  applyCreditNote(id: string, amountCents: number, operationId: string) { return this.settle(id, amountCents, 'credit', operationId); }

  private async settle(id: string, amount: number, kind: 'payment' | 'credit', operation: string) {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Invalid amount');
    if (typeof operation !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(operation)) throw new Error('A stable operation id is required');
    await this.exclusive(id, async connection => {
      const same = (row: {order_id: string, kind: string, amount_cents: string}) =>
        row.order_id === id && row.kind === kind && Number(row.amount_cents) === amount;
      const todo = await this.transaction(async db => {
        const order = await this.lockOrder(db,id);
        const {rows: done} = await db.query('SELECT order_id, kind, amount_cents FROM settlements WHERE id=$1',[operation]);
        if (done.length) {
          if (!same(done[0])) throw new Error('Operation id already used for another settlement');
          return false; // finished earlier, possibly by an attempt whose COMMIT reply was lost
        }
        const {rows} = await db.query('SELECT * FROM pending_settlements WHERE order_id=$1',[id]);
        if (rows.length) {
          if (rows[0].id !== operation) throw new Error('Another settlement is pending');
          if (!same(rows[0])) throw new Error('Operation id already used for another settlement');
          return true;
        }
        if (!order.xero_invoice_id || amount > Number(order.amount_due_cents)) throw new Error('Insufficient invoice balance');
        await db.query(`INSERT INTO pending_settlements(order_id,id,kind,amount_cents,effective_date)
          VALUES ($1,$2,$3,$4,(now() AT TIME ZONE $5)::date)`,[id,operation,kind,amount,this.timeZone]);
        return true;
      }, connection);
      if (!todo) return;
      // The outbox row is committed; call Xero with no transaction open and no row lock held.
      const {rows: [order]} = await connection.query('SELECT customer_id, xero_invoice_id FROM orders WHERE id=$1',[id]);
      const {rows} = await connection.query('SELECT effective_date::text AS date FROM pending_settlements WHERE id=$1',[operation]);
      if (!rows.length) return;
      if (kind === 'payment') {
        await this.xero.payment(operation,order.xero_invoice_id,amount/100,rows[0].date,this.accounts.bank);
      } else {
        await this.xero.credit(operation,order.customer_id,order.xero_invoice_id,amount/100,rows[0].date,this.accounts.sales);
      }
      await this.transaction(async db => {
        await this.lockOrder(db,id);
        await db.query(`UPDATE orders SET amount_due_cents=amount_due_cents-$2,
          amount_paid_cents=amount_paid_cents+$3, credited_cents=credited_cents+$4,
          status=CASE WHEN amount_due_cents=$2 THEN 'PAID' ELSE status END WHERE id=$1`,
          [id,amount,kind === 'payment' ? amount : 0,kind === 'credit' ? amount : 0]);
        await db.query('INSERT INTO settlements(id,order_id,kind,amount_cents) VALUES ($1,$2,$3,$4)',[operation,id,kind,amount]);
        await db.query('DELETE FROM pending_settlements WHERE id=$1',[operation]);
      }, connection);
    });
  }
}

function compare(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }
