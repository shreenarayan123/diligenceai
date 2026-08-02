export type OrderStatus = "active" | "stalled" | "resolved" | "routed_for_review";

export type StallReason =
  | "uncaptured_payment"
  | "oversold_inventory"
  | "carrier_exception"
  | "bad_address";

export type ResolutionAction =
  | "refund_direct"
  | "escalate"
  | "route_payment_team"
  | "route_inventory_team"
  | "route_address_correction";

export type ResolutionOutcome = "executed" | "escalated" | "routed";

export type EscalationStatus = "pending_manager_approval" | "approved" | "rejected";

export interface OrderRow {
  id: string;
  customer_id: string;
  status: OrderStatus;
  stall_reason: StallReason | null;
  total_amount: string;
  paid_amount: string;
  created_at: Date;
  sla_deadline: Date;
}

export interface CustomerRow {
  id: string;
  risk_score: number;
  created_at: Date;
}

export interface ResolutionRow {
  id: string;
  order_id: string;
  action_type: ResolutionAction;
  outcome: ResolutionOutcome;
  idempotency_key: string;
  amount: string | null;
  escalation_id: string | null;
  created_at: Date;
}
