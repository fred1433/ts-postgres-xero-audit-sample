CREATE TABLE stock (
  sku text NOT NULL,
  warehouse text NOT NULL,
  on_hand integer NOT NULL CHECK (on_hand >= 0),
  reserved integer NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND on_hand),
  PRIMARY KEY (sku, warehouse)
);

CREATE TABLE orders (
  id uuid PRIMARY KEY,
  customer_id text NOT NULL,
  created_on date NOT NULL, -- set by the module: the business date in its time zone
  shipped boolean NOT NULL DEFAULT false,
  xero_invoice_id text UNIQUE,
  status text NOT NULL DEFAULT 'UNINVOICED',
  subtotal_cents bigint,
  tax_cents bigint,
  total_cents bigint,
  amount_due_cents bigint CHECK (amount_due_cents >= 0),
  amount_paid_cents bigint NOT NULL DEFAULT 0,
  credited_cents bigint NOT NULL DEFAULT 0
);

CREATE TABLE order_lines (
  order_id uuid NOT NULL REFERENCES orders,
  position integer NOT NULL,
  sku text NOT NULL,
  warehouse text NOT NULL,
  qty integer NOT NULL CHECK (qty > 0),
  unit_price_ex_gst_cents integer NOT NULL CHECK (unit_price_ex_gst_cents >= 0),
  PRIMARY KEY (order_id, position),
  FOREIGN KEY (sku, warehouse) REFERENCES stock
);

-- Keep the request identity across rollbacks after a remote write.
-- id is the caller's operation id (the scheduler's job id), also sent to Xero as the Reference.
CREATE TABLE pending_settlements (
  order_id uuid PRIMARY KEY REFERENCES orders,
  id text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('payment', 'credit')),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  effective_date date NOT NULL -- set by the module, same rule
);

-- Finished settlements, by operation id: a job run again after its COMMIT reply was lost stops here.
CREATE TABLE settlements (
  id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders,
  kind text NOT NULL CHECK (kind IN ('payment', 'credit')),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  recorded_at timestamptz NOT NULL DEFAULT now()
);
