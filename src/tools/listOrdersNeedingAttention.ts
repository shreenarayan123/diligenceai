import { getPool } from "../db.js";
import type { StallReason } from "../types.js";

export interface StalledOrderSummary {
  order_id: string;
  customer_id: string;
  stall_reason: StallReason;
  total_amount: string;
  paid_amount: string;
  sla_deadline: string;
  days_past_sla: number;
}

export type ListOrdersResult = Record<StallReason, StalledOrderSummary[]>;

export async function listOrdersNeedingAttention(): Promise<ListOrdersResult> {
  const { rows } = await getPool().query<{
    id: string;
    customer_id: string;
    stall_reason: StallReason;
    total_amount: string;
    paid_amount: string;
    sla_deadline: Date;
  }>(
    `select id, customer_id, stall_reason, total_amount, paid_amount, sla_deadline
     from orders
     where status = 'stalled' and sla_deadline < now()
     order by sla_deadline asc`,
  );

  const grouped: ListOrdersResult = {
    uncaptured_payment: [],
    oversold_inventory: [],
    carrier_exception: [],
    bad_address: [],
  };

  const now = Date.now();
  for (const row of rows) {
    grouped[row.stall_reason].push({
      order_id: row.id,
      customer_id: row.customer_id,
      stall_reason: row.stall_reason,
      total_amount: row.total_amount,
      paid_amount: row.paid_amount,
      sla_deadline: row.sla_deadline.toISOString(),
      days_past_sla: Math.floor((now - row.sla_deadline.getTime()) / 86_400_000),
    });
  }

  return grouped;
}
