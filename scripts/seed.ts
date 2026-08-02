import "dotenv/config";
import { Client } from "pg";

// Demo/exploration data only -- not used by the automated test suite, which
// builds its own precise fixtures (see tests/fixtures.ts) so date-boundary
// cases land exactly where each test needs them.

const adminUrl = process.env.ADMIN_DATABASE_URL;
if (!adminUrl) {
  console.error("ADMIN_DATABASE_URL is not set (see .env.example)");
  process.exit(1);
}

const client = new Client({ connectionString: adminUrl });
await client.connect();

async function insertCustomer(riskScore: number, createdAt: string) {
  const { rows } = await client.query<{ id: string }>(
    `insert into customers (risk_score, created_at) values ($1, $2) returning id`,
    [riskScore, createdAt],
  );
  return rows[0]!.id;
}

async function insertOrder(opts: {
  customerId: string;
  status: string;
  stallReason: string | null;
  totalAmount: number;
  paidAmount: number;
  createdAt: string;
  slaDeadline: string;
}) {
  const { rows } = await client.query<{ id: string }>(
    `insert into orders (customer_id, status, stall_reason, total_amount, paid_amount, created_at, sla_deadline)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [
      opts.customerId,
      opts.status,
      opts.stallReason,
      opts.totalAmount,
      opts.paidAmount,
      opts.createdAt,
      opts.slaDeadline,
    ],
  );
  return rows[0]!.id;
}

try {
  await client.query("begin");

  const now = Date.now();
  const daysAgo = (n: number) => new Date(now - n * 86_400_000).toISOString();
  const daysFromNow = (n: number) => new Date(now + n * 86_400_000).toISOString();

  // --- Scenario 1: carrier_exception, verified, well within every gate bound
  // (refund-eligible, direct-execution path) -----------------------------
  {
    const customerId = await insertCustomer(10, daysAgo(400));
    const orderId = await insertOrder({
      customerId,
      status: "stalled",
      stallReason: "carrier_exception",
      totalAmount: 89.99,
      paidAmount: 89.99,
      createdAt: daysAgo(3),
      slaDeadline: daysAgo(1),
    });
    await client.query(
      `insert into payments (order_id, status, amount, captured_at) values ($1, 'succeeded', $2, $3)`,
      [orderId, 89.99, daysAgo(3)],
    );
    await client.query(
      `insert into fulfillment_events (order_id, carrier, status, exception_code, occurred_at)
       values ($1, 'UPS', 'exception_verified', 'LOST_IN_TRANSIT', $2)`,
      [orderId, daysAgo(1)],
    );
  }

  // --- Scenario 2: carrier_exception, but exception not yet verified
  // (must escalate) --------------------------------------------------------
  {
    const customerId = await insertCustomer(20, daysAgo(200));
    const orderId = await insertOrder({
      customerId,
      status: "stalled",
      stallReason: "carrier_exception",
      totalAmount: 45.0,
      paidAmount: 45.0,
      createdAt: daysAgo(5),
      slaDeadline: daysAgo(1),
    });
    await client.query(
      `insert into payments (order_id, status, amount, captured_at) values ($1, 'succeeded', $2, $3)`,
      [orderId, 45.0, daysAgo(5)],
    );
    await client.query(
      `insert into fulfillment_events (order_id, carrier, status, exception_code, occurred_at)
       values ($1, 'FedEx', 'exception_unverified', 'DAMAGED', $2)`,
      [orderId, daysAgo(1)],
    );
  }

  // --- Scenario 3: uncaptured_payment (route_payment_team) ---------------
  {
    const customerId = await insertCustomer(15, daysAgo(100));
    const orderId = await insertOrder({
      customerId,
      status: "stalled",
      stallReason: "uncaptured_payment",
      totalAmount: 120.5,
      paidAmount: 0,
      createdAt: daysAgo(4),
      slaDeadline: daysAgo(1),
    });
    await client.query(
      `insert into payments (order_id, status, amount, captured_at) values ($1, 'failed', $2, null)`,
      [orderId, 120.5],
    );
  }

  // --- Scenario 4: oversold_inventory (route_inventory_team) -------------
  {
    const customerId = await insertCustomer(30, daysAgo(600));
    const orderId = await insertOrder({
      customerId,
      status: "stalled",
      stallReason: "oversold_inventory",
      totalAmount: 60.0,
      paidAmount: 60.0,
      createdAt: daysAgo(6),
      slaDeadline: daysAgo(2),
    });
    await client.query(
      `insert into payments (order_id, status, amount, captured_at) values ($1, 'succeeded', $2, $3)`,
      [orderId, 60.0, daysAgo(6)],
    );
    await client.query(
      `insert into inventory_reservations (order_id, sku, requested_qty, reserved_qty, status)
       values ($1, 'SKU-42', 3, 1, 'oversold')`,
      [orderId],
    );
  }

  // --- Scenario 5: bad_address (route_address_correction) ----------------
  {
    const customerId = await insertCustomer(5, daysAgo(50));
    const orderId = await insertOrder({
      customerId,
      status: "stalled",
      stallReason: "bad_address",
      totalAmount: 32.25,
      paidAmount: 32.25,
      createdAt: daysAgo(2),
      slaDeadline: daysAgo(1),
    });
    await client.query(
      `insert into payments (order_id, status, amount, captured_at) values ($1, 'succeeded', $2, $3)`,
      [orderId, 32.25, daysAgo(2)],
    );
    await client.query(
      `insert into addresses (order_id, validated, validation_error) values ($1, false, 'unit_number_missing')`,
      [orderId],
    );
  }

  // --- Scenario 6: high-risk customer, refund-eligible stall but risk gate
  // fails (must escalate) --------------------------------------------------
  {
    const customerId = await insertCustomer(85, daysAgo(30));
    const orderId = await insertOrder({
      customerId,
      status: "stalled",
      stallReason: "carrier_exception",
      totalAmount: 75.0,
      paidAmount: 75.0,
      createdAt: daysAgo(2),
      slaDeadline: daysAgo(1),
    });
    await client.query(
      `insert into payments (order_id, status, amount, captured_at) values ($1, 'succeeded', $2, $3)`,
      [orderId, 75.0, daysAgo(2)],
    );
    await client.query(
      `insert into fulfillment_events (order_id, carrier, status, exception_code, occurred_at)
       values ($1, 'USPS', 'exception_verified', 'LOST_IN_TRANSIT', $2)`,
      [orderId, daysAgo(1)],
    );
  }

  // --- Scenario 7: active order, not yet stalled (control case) ----------
  {
    const customerId = await insertCustomer(12, daysAgo(1));
    await insertOrder({
      customerId,
      status: "active",
      stallReason: null,
      totalAmount: 55.0,
      paidAmount: 55.0,
      createdAt: daysAgo(1),
      slaDeadline: daysFromNow(2),
    });
  }

  await client.query("commit");
  console.log("seed complete: 7 demo orders inserted");
} catch (err) {
  await client.query("rollback");
  throw err;
} finally {
  await client.end();
}
