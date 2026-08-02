import { describe, expect, it } from "vitest";
import "./setup.js";
import { adminPool } from "./setup.js";
import { resolveOrder } from "../src/tools/resolveOrder.js";
import { createRefundEligibleOrder } from "./fixtures.js";

async function countRows(table: string, orderId: string): Promise<number> {
  const { rows } = await adminPool.query(
    `select count(*)::int as n from ${table} where order_id = $1`,
    [orderId],
  );
  return rows[0].n;
}

describe("idempotency (invariant 3)", () => {
  it("retrying the same idempotency_key produces exactly one resolutions row and one audit_log row", async () => {
    const { orderId } = await createRefundEligibleOrder();
    const key = "idem-key-sequential-1";

    const first = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: key,
      amount: 100,
    });
    const second = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: key,
      amount: 100,
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.resolution.id).toBe(first.resolution.id);

    expect(await countRows("resolutions", orderId)).toBe(1);
    expect(await countRows("audit_log", orderId)).toBe(1);
  });

  it("a second, different idempotency_key for an already-resolved order is rejected, not double-executed", async () => {
    const { orderId } = await createRefundEligibleOrder();

    const first = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: "key-a",
      amount: 100,
    });
    expect(first.ok).toBe(true);

    const second = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: "key-b",
      amount: 100,
    });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    // The rejection must name the resolution that actually did it -- a
    // caller with a fresh/different key needs more than "not stalled".
    if (!first.ok) return;
    expect(second.error).toContain(first.resolution.id);
    expect(second.error).toContain("executed");

    expect(await countRows("resolutions", orderId)).toBe(1);
    expect(await countRows("audit_log", orderId)).toBe(1);
  });

  it("concurrent requests sharing one idempotency_key: exactly one resolutions row, both callers get the same outcome", async () => {
    const { orderId } = await createRefundEligibleOrder();
    const key = "idem-key-concurrent-1";

    const [a, b] = await Promise.all([
      resolveOrder({ order_id: orderId, action: "refund_direct", idempotency_key: key, amount: 100 }),
      resolveOrder({ order_id: orderId, action: "refund_direct", idempotency_key: key, amount: 100 }),
    ]);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    // Exactly one of the two calls did the actual work; the other replayed it.
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(a.resolution.id).toBe(b.resolution.id);
    expect(a.resolution.outcome).toBe(b.resolution.outcome);

    expect(await countRows("resolutions", orderId)).toBe(1);
    expect(await countRows("audit_log", orderId)).toBe(1);

    const { rows } = await adminPool.query("select status from orders where id = $1", [orderId]);
    expect(rows[0].status).toBe("resolved");
  });

  it("concurrent requests sharing one idempotency_key on a gate-failing order escalate exactly once", async () => {
    const { orderId } = await createRefundEligibleOrder({ riskScore: 90 }); // fails risk gate
    const key = "idem-key-concurrent-escalate-1";

    const [a, b] = await Promise.all([
      resolveOrder({ order_id: orderId, action: "refund_direct", idempotency_key: key, amount: 100 }),
      resolveOrder({ order_id: orderId, action: "refund_direct", idempotency_key: key, amount: 100 }),
    ]);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    expect(a.resolution.outcome).toBe("escalated");
    expect(b.resolution.outcome).toBe("escalated");
    expect(a.resolution.id).toBe(b.resolution.id);

    expect(await countRows("resolutions", orderId)).toBe(1);
    expect(await countRows("audit_log", orderId)).toBe(1);

    const { rows } = await adminPool.query(
      "select count(*)::int as n from escalations e join resolutions r on r.id = e.resolution_id where r.order_id = $1",
      [orderId],
    );
    expect(rows[0].n).toBe(1);
  });
});
