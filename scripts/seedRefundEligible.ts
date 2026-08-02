import "dotenv/config";
import { Client } from "pg";

// Adds a handful of carrier_exception orders purpose-built for poking at the
// direct-refund gate via resolve_order, on top of whatever db:seed already
// inserted. Safe to run multiple times -- each run just adds more rows.

const adminUrl = process.env.ADMIN_DATABASE_URL;
if (!adminUrl) {
  console.error("ADMIN_DATABASE_URL is not set (see .env.example)");
  process.exit(1);
}

const client = new Client({ connectionString: adminUrl });
await client.connect();

const DAY_MS = 24 * 60 * 60 * 1000;
const now = Date.now();
const daysAgo = (n: number) => new Date(now - n * DAY_MS).toISOString();

async function insertCustomer(riskScore: number, createdAt: string) {
  const { rows } = await client.query<{ id: string }>(
    `insert into customers (risk_score, created_at) values ($1, $2) returning id`,
    [riskScore, createdAt],
  );
  return rows[0]!.id;
}

async function insertOrder(opts: {
  customerId: string;
  totalAmount: number;
  paidAmount: number;
  createdAt: string;
}) {
  const { rows } = await client.query<{ id: string }>(
    `insert into orders (customer_id, status, stall_reason, total_amount, paid_amount, created_at, sla_deadline)
     values ($1, 'stalled', 'carrier_exception', $2, $3, $4, $5) returning id`,
    [opts.customerId, opts.totalAmount, opts.paidAmount, opts.createdAt, daysAgo(1)],
  );
  return rows[0]!.id;
}

async function insertPayment(orderId: string, amount: number, capturedAt: string) {
  await client.query(
    `insert into payments (order_id, status, amount, captured_at) values ($1, 'succeeded', $2, $3)`,
    [orderId, amount, capturedAt],
  );
}

async function insertFulfillmentEvent(orderId: string, status: string, occurredAt: string) {
  await client.query(
    `insert into fulfillment_events (order_id, carrier, status, exception_code, occurred_at)
     values ($1, 'UPS', $2, 'LOST_IN_TRANSIT', $3)`,
    [orderId, status, occurredAt],
  );
}

const results: { label: string; orderId: string; note: string }[] = [];

try {
  await client.query("begin");

  // A. Plenty of headroom on every condition -- request any amount up to 40.
  {
    const customerId = await insertCustomer(5, daysAgo(400));
    const orderId = await insertOrder({
      customerId,
      totalAmount: 40,
      paidAmount: 40,
      createdAt: daysAgo(2),
    });
    await insertPayment(orderId, 40, daysAgo(2));
    await insertFulfillmentEvent(orderId, "exception_verified", daysAgo(1));
    results.push({
      label: "A: clean pass, small amount",
      orderId,
      note: "try refund_direct amount <= 40 -> executed",
    });
  }

  // B. paid_amount 200 -- lets you probe the $150 cap independent of the
  // paid_amount check (150 passes, 150.01 fails on amount, 200 fails on amount).
  {
    const customerId = await insertCustomer(20, daysAgo(500));
    const orderId = await insertOrder({
      customerId,
      totalAmount: 200,
      paidAmount: 200,
      createdAt: daysAgo(10),
    });
    await insertPayment(orderId, 200, daysAgo(10));
    await insertFulfillmentEvent(orderId, "exception_verified", daysAgo(1));
    results.push({
      label: "B: probe the $150 cap (paid_amount=200)",
      orderId,
      note: "amount=150 -> executed; amount=150.01 or amount=200 -> escalated (over cap)",
    });
  }

  // C. Order created ~29.9 days ago -- just inside the 30-day window.
  {
    const customerId = await insertCustomer(10, daysAgo(60));
    const orderId = await insertOrder({
      customerId,
      totalAmount: 75,
      paidAmount: 75,
      createdAt: new Date(now - 29 * DAY_MS - 23 * 60 * 60 * 1000).toISOString(),
    });
    await insertPayment(orderId, 75, daysAgo(29));
    await insertFulfillmentEvent(orderId, "exception_verified", daysAgo(1));
    results.push({
      label: "C: near the 30-day age boundary (still inside)",
      orderId,
      note: "amount <= 75 -> executed",
    });
  }

  // D. Everything fine except the exception isn't verified yet -- contrast case.
  {
    const customerId = await insertCustomer(10, daysAgo(100));
    const orderId = await insertOrder({
      customerId,
      totalAmount: 50,
      paidAmount: 50,
      createdAt: daysAgo(2),
    });
    await insertPayment(orderId, 50, daysAgo(2));
    await insertFulfillmentEvent(orderId, "exception_unverified", daysAgo(1));
    results.push({
      label: "D: contrast case -- unverified exception",
      orderId,
      note: "amount <= 50 -> escalated (gate fails on carrierExceptionVerified)",
    });
  }

  await client.query("commit");

  console.log("\nRefund-gate test orders inserted:\n");
  for (const r of results) {
    console.log(`${r.label}\n  order_id: ${r.orderId}\n  ${r.note}\n`);
  }
} catch (err) {
  await client.query("rollback");
  throw err;
} finally {
  await client.end();
}
