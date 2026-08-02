import { describe, expect, it } from "vitest";
import "./setup.js";
import { adminPool } from "./setup.js";
import { resolveOrder } from "../src/tools/resolveOrder.js";
import { diagnoseStalledOrder } from "../src/tools/diagnoseStalledOrder.js";
import { listOrdersNeedingAttention } from "../src/tools/listOrdersNeedingAttention.js";
import { createRefundEligibleOrder } from "./fixtures.js";

describe("escalation approval never triggers a second MCP-driven resolution", () => {
  it("manually approving the escalation does not change orders.status or create new rows, and a later resolve_order call still just replays the escalated outcome", async () => {
    const { orderId } = await createRefundEligibleOrder({ riskScore: 90 }); // fails risk gate -> escalates

    const first = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: "esc-1",
      amount: 100,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.resolution.outcome).toBe("escalated");
    const resolutionId = first.resolution.id;

    // Simulate a human approving the escalation directly against the DB,
    // exactly as spec describes (outside this MCP -- no tool exists for it).
    await adminPool.query(
      `update escalations
       set status = 'approved', resolved_by = 'mgr_test', resolved_at = now(),
           human_outcome = 'approved for manual refund'
       where resolution_id = $1`,
      [resolutionId],
    );

    // The order must NOT have been silently resolved by that update.
    const { rows: orderRows } = await adminPool.query(
      "select status from orders where id = $1",
      [orderId],
    );
    expect(orderRows[0].status).toBe("stalled");

    // No second resolution or audit entry was created as a side effect.
    const { rows: resCount } = await adminPool.query(
      "select count(*)::int as n from resolutions where order_id = $1",
      [orderId],
    );
    expect(resCount[0].n).toBe(1);
    const { rows: auditCount } = await adminPool.query(
      "select count(*)::int as n from audit_log where order_id = $1",
      [orderId],
    );
    expect(auditCount[0].n).toBe(1);

    // The MCP's own read tools still see the order as stalled and unaffected
    // by the out-of-band approval.
    const diagnosis = await diagnoseStalledOrder(orderId);
    expect(diagnosis.ok).toBe(true);
    if (diagnosis.ok) {
      expect(diagnosis.status).toBe("stalled");
    }
    const list = await listOrdersNeedingAttention();
    expect(list.carrier_exception.some((o) => o.order_id === orderId)).toBe(true);

    // A later resolve_order call for the same order+amount (new idempotency
    // key, simulating the agent trying again after hearing "it's approved")
    // must not execute a refund -- it only replays the existing escalated
    // resolution, per spec: "the MCP's resolve_order tool does not create a
    // second resolution or mutate orders.status as a result of an
    // escalation being approved."
    const second = await resolveOrder({
      order_id: orderId,
      action: "refund_direct",
      idempotency_key: "esc-2-different-key",
      amount: 100,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.replayed).toBe(true);
    expect(second.resolution.outcome).toBe("escalated");
    expect(second.resolution.id).toBe(resolutionId);

    const { rows: finalOrderRows } = await adminPool.query(
      "select status from orders where id = $1",
      [orderId],
    );
    expect(finalOrderRows[0].status).toBe("stalled");

    const { rows: finalResCount } = await adminPool.query(
      "select count(*)::int as n from resolutions where order_id = $1",
      [orderId],
    );
    expect(finalResCount[0].n).toBe(1);
  });
});
