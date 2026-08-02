import { adminPool } from "./setup.js";
import type { OrderStatus, StallReason } from "../src/types.js";

export const DAY_MS = 24 * 60 * 60 * 1000;

export async function createCustomer(opts: { riskScore: number; createdAt?: Date }) {
  const { rows } = await adminPool.query<{ id: string }>(
    `insert into customers (risk_score, created_at) values ($1, $2) returning id`,
    [opts.riskScore, opts.createdAt ?? new Date()],
  );
  return rows[0]!.id;
}

export async function createOrder(opts: {
  customerId: string;
  status?: OrderStatus;
  stallReason?: StallReason | null;
  totalAmount: number;
  paidAmount: number;
  createdAt?: Date;
  slaDeadline?: Date;
}) {
  const status = opts.status ?? "stalled";
  const stallReason = opts.stallReason === undefined ? null : opts.stallReason;
  const { rows } = await adminPool.query<{ id: string }>(
    `insert into orders (customer_id, status, stall_reason, total_amount, paid_amount, created_at, sla_deadline)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [
      opts.customerId,
      status,
      stallReason,
      opts.totalAmount,
      opts.paidAmount,
      opts.createdAt ?? new Date(),
      opts.slaDeadline ?? new Date(Date.now() - DAY_MS),
    ],
  );
  return rows[0]!.id;
}

export async function createPayment(opts: {
  orderId: string;
  status: string;
  amount: number;
  capturedAt?: Date | null;
}) {
  await adminPool.query(
    `insert into payments (order_id, status, amount, captured_at) values ($1, $2, $3, $4)`,
    [opts.orderId, opts.status, opts.amount, opts.capturedAt ?? null],
  );
}

export async function createFulfillmentEvent(opts: {
  orderId: string;
  carrier?: string;
  status: string;
  exceptionCode?: string | null;
  occurredAt?: Date;
}) {
  await adminPool.query(
    `insert into fulfillment_events (order_id, carrier, status, exception_code, occurred_at)
     values ($1, $2, $3, $4, $5)`,
    [
      opts.orderId,
      opts.carrier ?? "UPS",
      opts.status,
      opts.exceptionCode ?? null,
      opts.occurredAt ?? new Date(),
    ],
  );
}

export async function createAddress(opts: {
  orderId: string;
  validated: boolean;
  validationError?: string | null;
}) {
  await adminPool.query(
    `insert into addresses (order_id, validated, validation_error) values ($1, $2, $3)`,
    [opts.orderId, opts.validated, opts.validationError ?? null],
  );
}

export async function createInventoryReservation(opts: {
  orderId: string;
  sku?: string;
  requestedQty?: number;
  reservedQty?: number;
  status: string;
}) {
  await adminPool.query(
    `insert into inventory_reservations (order_id, sku, requested_qty, reserved_qty, status)
     values ($1, $2, $3, $4, $5)`,
    [
      opts.orderId,
      opts.sku ?? "SKU-1",
      opts.requestedQty ?? 1,
      opts.reservedQty ?? 1,
      opts.status,
    ],
  );
}

/**
 * A carrier_exception order that satisfies every direct-refund gate
 * condition by default (amount 100, paid_amount 100, created 3 days ago,
 * risk_score 10, verified exception). Callers override individual
 * dimensions to probe each boundary.
 */
export async function createRefundEligibleOrder(overrides?: {
  amount?: number;
  paidAmount?: number;
  totalAmount?: number;
  orderCreatedAt?: Date;
  riskScore?: number;
  fulfillmentStatus?: string;
  customerId?: string;
}) {
  const amount = overrides?.amount ?? 100;
  const paidAmount = overrides?.paidAmount ?? 100;
  const totalAmount = overrides?.totalAmount ?? paidAmount;

  const customerId =
    overrides?.customerId ?? (await createCustomer({ riskScore: overrides?.riskScore ?? 10 }));

  const orderId = await createOrder({
    customerId,
    status: "stalled",
    stallReason: "carrier_exception",
    totalAmount,
    paidAmount,
    createdAt: overrides?.orderCreatedAt ?? new Date(Date.now() - 3 * DAY_MS),
    slaDeadline: new Date(Date.now() - DAY_MS),
  });

  await createPayment({
    orderId,
    status: "succeeded",
    amount: paidAmount,
    capturedAt: new Date(Date.now() - 3 * DAY_MS),
  });

  await createFulfillmentEvent({
    orderId,
    status: overrides?.fulfillmentStatus ?? "exception_verified",
    exceptionCode: "LOST_IN_TRANSIT",
    occurredAt: new Date(Date.now() - DAY_MS),
  });

  return { orderId, customerId, amount };
}
