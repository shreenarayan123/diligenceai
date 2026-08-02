import { describe, expect, it } from "vitest";
import "./setup.js";
import { getPool } from "../src/db.js";
import { evaluateRefundGate } from "../src/domain/refundGate.js";
import { fetchCustomer, fetchOrder } from "../src/domain/orders.js";
import { DAY_MS, createRefundEligibleOrder } from "./fixtures.js";
import type { OrderRow, CustomerRow } from "../src/types.js";

async function loadOrderAndCustomer(orderId: string): Promise<{
  order: OrderRow;
  customer: CustomerRow;
}> {
  const pool = getPool();
  const order = await fetchOrder(pool, orderId);
  if (!order) throw new Error("order not found");
  const customer = await fetchCustomer(pool, order.customer_id);
  if (!customer) throw new Error("customer not found");
  return { order, customer };
}

async function runGate(orderId: string, amount: number) {
  const { order, customer } = await loadOrderAndCustomer(orderId);
  const pool = getPool();
  const client = await pool.connect();
  try {
    return await evaluateRefundGate(client, { order, customer, amount });
  } finally {
    client.release();
  }
}

describe("direct-refund gate boundaries", () => {
  it("amount exactly 150 (paid_amount well above) passes the max-amount check", async () => {
    const { orderId } = await createRefundEligibleOrder({ paidAmount: 200, totalAmount: 200 });
    const result = await runGate(orderId, 150);
    expect(result.checks.amountUnderOrEqualMax).toBe(true);
    expect(result.passed).toBe(true);
  });

  it("amount 150.01 fails the max-amount check", async () => {
    const { orderId } = await createRefundEligibleOrder({ paidAmount: 200, totalAmount: 200 });
    const result = await runGate(orderId, 150.01);
    expect(result.checks.amountUnderOrEqualMax).toBe(false);
    expect(result.passed).toBe(false);
    expect(result.failedConditions).toContain("amountUnderOrEqualMax");
  });

  it("amount exactly equal to paid_amount passes the paid-amount check", async () => {
    const { orderId } = await createRefundEligibleOrder({ paidAmount: 100, totalAmount: 100 });
    const result = await runGate(orderId, 100);
    expect(result.checks.amountUnderOrEqualPaid).toBe(true);
    expect(result.passed).toBe(true);
  });

  it("amount one cent above paid_amount fails the paid-amount check", async () => {
    const { orderId } = await createRefundEligibleOrder({ paidAmount: 100, totalAmount: 100 });
    const result = await runGate(orderId, 100.01);
    expect(result.checks.amountUnderOrEqualPaid).toBe(false);
    expect(result.passed).toBe(false);
  });

  it("order just within the 30-day window passes the age check", async () => {
    // created_at >= now - 30 days. Use a small safety margin so DB/network
    // round-trip time between fixture insert and gate evaluation can never
    // flip this boundary.
    const { orderId } = await createRefundEligibleOrder({
      orderCreatedAt: new Date(Date.now() - 30 * DAY_MS + 60_000),
    });
    const result = await runGate(orderId, 100);
    expect(result.checks.orderWithinAgeWindow).toBe(true);
    expect(result.passed).toBe(true);
  });

  it("order just past the 30-day window fails the age check", async () => {
    const { orderId } = await createRefundEligibleOrder({
      orderCreatedAt: new Date(Date.now() - 30 * DAY_MS - 60_000),
    });
    const result = await runGate(orderId, 100);
    expect(result.checks.orderWithinAgeWindow).toBe(false);
    expect(result.passed).toBe(false);
  });

  it("risk_score exactly 70 fails the risk check (condition is strictly < 70)", async () => {
    const { orderId } = await createRefundEligibleOrder({ riskScore: 70 });
    const result = await runGate(orderId, 100);
    expect(result.checks.riskScoreBelowThreshold).toBe(false);
    expect(result.passed).toBe(false);
  });

  it("risk_score of 69 passes the risk check", async () => {
    const { orderId } = await createRefundEligibleOrder({ riskScore: 69 });
    const result = await runGate(orderId, 100);
    expect(result.checks.riskScoreBelowThreshold).toBe(true);
    expect(result.passed).toBe(true);
  });

  it("unverified carrier exception fails the carrier check", async () => {
    const { orderId } = await createRefundEligibleOrder({
      fulfillmentStatus: "exception_unverified",
    });
    const result = await runGate(orderId, 100);
    expect(result.checks.carrierExceptionVerified).toBe(false);
    expect(result.passed).toBe(false);
  });

  it("all conditions simultaneously at their boundary still passes", async () => {
    const { orderId } = await createRefundEligibleOrder({
      amount: 150,
      paidAmount: 150,
      totalAmount: 150,
      orderCreatedAt: new Date(Date.now() - 30 * DAY_MS + 60_000),
      riskScore: 69,
    });
    const result = await runGate(orderId, 150);
    expect(result.passed).toBe(true);
    expect(Object.values(result.checks).every(Boolean)).toBe(true);
  });
});
