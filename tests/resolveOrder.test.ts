import { describe, expect, it } from "vitest";
import "./setup.js";
import { adminPool } from "./setup.js";
import { resolveOrder } from "../src/tools/resolveOrder.js";
import {
  createCustomer,
  createOrder,
  createPayment,
  createInventoryReservation,
  createAddress,
  createRefundEligibleOrder,
  DAY_MS,
} from "./fixtures.js";

describe("resolve_order: action validity (invariant 4)", () => {
  it("rejects a route action for a carrier_exception order", async () => {
    const { orderId } = await createRefundEligibleOrder();
    const result = await resolveOrder({
      order_id: orderId,
      action: "route_payment_team",
      idempotency_key: "k1",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/not valid for stall_reason/);
  });

  it("rejects refund_direct for a bad_address order", async () => {
    const customerId = await createCustomer({ riskScore: 5 });
    const orderId = await createOrder({
      customerId,
      stallReason: "bad_address",
      totalAmount: 50,
      paidAmount: 50,
    });
    await createAddress({ orderId, validated: false, validationError: "missing_unit" });

    const result = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: "k2",
      amount: 50,
    });
    expect(result.ok).toBe(false);
  });

  it("accepts route_inventory_team for an oversold_inventory order and routes it", async () => {
    const customerId = await createCustomer({ riskScore: 5 });
    const orderId = await createOrder({
      customerId,
      stallReason: "oversold_inventory",
      totalAmount: 50,
      paidAmount: 50,
    });
    await createInventoryReservation({ orderId, status: "oversold" });

    const result = await resolveOrder({
      order_id: orderId,
      action: "route_inventory_team",
      idempotency_key: "k3",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.resolution.outcome).toBe("routed");

    const { rows } = await adminPool.query("select status from orders where id = $1", [orderId]);
    expect(rows[0].status).toBe("routed_for_review");
  });

  it("rejects amount provided on a route action", async () => {
    const customerId = await createCustomer({ riskScore: 5 });
    const orderId = await createOrder({
      customerId,
      stallReason: "uncaptured_payment",
      totalAmount: 50,
      paidAmount: 0,
    });
    await createPayment({ orderId, status: "failed", amount: 50 });

    const result = await resolveOrder({
      order_id: orderId,
      action: "route_payment_team",
      idempotency_key: "k4",
      amount: 10,
    });
    expect(result.ok).toBe(false);
  });

  it("rejects missing amount on a refund action", async () => {
    const { orderId } = await createRefundEligibleOrder();
    const result = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: "k5",
    });
    expect(result.ok).toBe(false);
  });

  it("rejects an action for an order that is not currently stalled", async () => {
    const customerId = await createCustomer({ riskScore: 5 });
    const orderId = await createOrder({
      customerId,
      status: "active",
      stallReason: null,
      totalAmount: 50,
      paidAmount: 50,
      slaDeadline: new Date(Date.now() + DAY_MS),
    });

    const result = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: "k6",
      amount: 10,
    });
    expect(result.ok).toBe(false);
  });
});

describe("resolve_order: escalate action (forced escalation)", () => {
  it("escalate always creates a pending escalation without evaluating the gate outcome as executed", async () => {
    const { orderId } = await createRefundEligibleOrder(); // would otherwise pass the gate
    const result = await resolveOrder({
      order_id: orderId,
      action: "escalate",
      idempotency_key: "k7",
      amount: 100,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.resolution.outcome).toBe("escalated");
    expect(result.resolution.action_type).toBe("escalate");

    const { rows } = await adminPool.query("select status from orders where id = $1", [orderId]);
    expect(rows[0].status).toBe("stalled");
  });
});

describe("resolve_order: refund_direct uniqueness (invariant 2)", () => {
  it("a second refund_direct attempt at the same amount (different idempotency_key) returns the prior outcome instead of creating a duplicate row", async () => {
    const { orderId } = await createRefundEligibleOrder({ riskScore: 90 }); // gate fails -> escalates

    const first = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: "dup-1",
      amount: 100,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.resolution.outcome).toBe("escalated");

    const second = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: "dup-2",
      amount: 100,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.replayed).toBe(true);
    expect(second.resolution.id).toBe(first.resolution.id);

    const { rows } = await adminPool.query(
      "select count(*)::int as n from resolutions where order_id = $1",
      [orderId],
    );
    expect(rows[0].n).toBe(1);
  });
});

describe("resolve_order: unknown order / customer", () => {
  it("rejects an unknown order_id", async () => {
    const result = await resolveOrder({
      order_id: "00000000-0000-0000-0000-000000000000",
      action: "refund_direct",
      idempotency_key: "k8",
      amount: 10,
    });
    expect(result.ok).toBe(false);
  });
});
