import { getPool } from "../db.js";
import { getOrderTimeline as queryTimeline, type TimelineEvent } from "../domain/timeline.js";
import { fetchOrder } from "../domain/orders.js";

export type GetOrderTimelineResult =
  | { ok: true; order_id: string; events: TimelineEvent[] }
  | { ok: false; error: string };

export async function getOrderTimeline(orderId: string): Promise<GetOrderTimelineResult> {
  const pool = getPool();
  const order = await fetchOrder(pool, orderId);
  if (!order) {
    return { ok: false, error: `order ${orderId} not found` };
  }

  const client = await pool.connect();
  try {
    const events = await queryTimeline(client, orderId);
    return { ok: true, order_id: orderId, events };
  } finally {
    client.release();
  }
}
