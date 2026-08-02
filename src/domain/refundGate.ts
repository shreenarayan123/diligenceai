import type pg from "pg";
import type { CustomerRow, OrderRow } from "../types.js";

export const REFUND_MAX_AMOUNT = 150;
export const REFUND_MAX_ORDER_AGE_DAYS = 30;
export const REFUND_MAX_RISK_SCORE = 70; // exclusive: risk_score must be < 70

export interface RefundGateChecks {
  amountUnderOrEqualMax: boolean;
  amountUnderOrEqualPaid: boolean;
  orderWithinAgeWindow: boolean;
  riskScoreBelowThreshold: boolean;
  carrierExceptionVerified: boolean;
  noPriorRefundAtAmount: boolean;
}

export interface RefundGateResult {
  passed: boolean;
  checks: RefundGateChecks;
  failedConditions: string[];
}

/**
 * Direct-refund gate (spec: all five conditions must hold, else escalate).
 * Must run inside the same transaction that will insert the resulting
 * resolutions row, so the "no prior refund at this amount" check and the
 * insert are consistent for a given request.
 */
export async function evaluateRefundGate(
  client: pg.PoolClient,
  params: { order: OrderRow; customer: CustomerRow; amount: number },
): Promise<RefundGateResult> {
  const { order, customer, amount } = params;

  const paidAmount = Number(order.paid_amount);
  const orderAgeMs = Date.now() - order.created_at.getTime();
  const maxAgeMs = REFUND_MAX_ORDER_AGE_DAYS * 24 * 60 * 60 * 1000;

  const { rows: latestFulfillment } = await client.query<{ status: string }>(
    `select status from fulfillment_events
     where order_id = $1
     order by occurred_at desc, id desc
     limit 1`,
    [order.id],
  );

  const { rows: priorRefunds } = await client.query(
    `select 1 from resolutions
     where order_id = $1 and action_type = 'refund_direct' and amount = $2
     limit 1`,
    [order.id, amount],
  );

  const checks: RefundGateChecks = {
    amountUnderOrEqualMax: amount <= REFUND_MAX_AMOUNT,
    amountUnderOrEqualPaid: amount <= paidAmount,
    orderWithinAgeWindow: orderAgeMs <= maxAgeMs,
    riskScoreBelowThreshold: customer.risk_score < REFUND_MAX_RISK_SCORE,
    carrierExceptionVerified: latestFulfillment[0]?.status === "exception_verified",
    noPriorRefundAtAmount: priorRefunds.length === 0,
  };

  const failedConditions = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);

  return { passed: failedConditions.length === 0, checks, failedConditions };
}
