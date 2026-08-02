import { getPool } from "../db.js";
import { VALID_ACTIONS_BY_STALL_REASON } from "../domain/actions.js";
import { fetchCustomer, fetchOrder } from "../domain/orders.js";
import { evaluateRefundGate, type RefundGateResult } from "../domain/refundGate.js";
import { getOrderTimeline } from "../domain/timeline.js";
import type { ResolutionAction, StallReason } from "../types.js";

interface Evidence {
  event_type: string;
  event_time: string;
  detail: Record<string, unknown>;
}

export type DiagnoseStalledOrderResult =
  | {
      ok: true;
      order_id: string;
      status: string;
      stall_reason: StallReason;
      evidence: Evidence[];
      valid_actions: ResolutionAction[];
      /**
       * Illustrative only: previews the direct-refund gate as if a refund
       * for the full paid_amount were requested right now. resolve_order
       * re-evaluates the gate for the *actual* requested amount inside its
       * own transaction -- this is not a guarantee of that outcome.
       */
      refund_gate_preview?: RefundGateResult & { previewed_amount: number };
    }
  | { ok: false; error: string };

export async function diagnoseStalledOrder(orderId: string): Promise<DiagnoseStalledOrderResult> {
  const pool = getPool();
  const order = await fetchOrder(pool, orderId);
  if (!order) {
    return { ok: false, error: `order ${orderId} not found` };
  }
  if (order.status !== "stalled" || !order.stall_reason) {
    return {
      ok: false,
      error: `order ${orderId} is not currently stalled (status='${order.status}')`,
    };
  }

  const client = await pool.connect();
  try {
    const timeline = await getOrderTimeline(client, orderId);
    const evidence: Evidence[] = timeline.map((e) => ({
      event_type: e.event_type,
      event_time: e.event_time.toISOString(),
      detail: e.detail,
    }));

    const result: DiagnoseStalledOrderResult = {
      ok: true,
      order_id: orderId,
      status: order.status,
      stall_reason: order.stall_reason,
      evidence,
      valid_actions: VALID_ACTIONS_BY_STALL_REASON[order.stall_reason],
    };

    if (order.stall_reason === "carrier_exception") {
      const customer = await fetchCustomer(client, order.customer_id);
      if (customer) {
        const previewedAmount = Math.min(Number(order.paid_amount), Number(order.total_amount));
        const gate = await evaluateRefundGate(client, {
          order,
          customer,
          amount: previewedAmount,
        });
        result.refund_gate_preview = { ...gate, previewed_amount: previewedAmount };
      }
    }

    return result;
  } finally {
    client.release();
  }
}
