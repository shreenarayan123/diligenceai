import type { ResolutionAction, StallReason } from "../types.js";

/**
 * Actions valid for each diagnosed stall_reason. carrier_exception is the
 * only refund-eligible stall (refund_direct attempts the five-condition
 * gate; escalate forces a manager-approval escalation without attempting
 * the gate). The other three stall reasons are non-mutating routes to the
 * team that owns the underlying issue.
 */
export const VALID_ACTIONS_BY_STALL_REASON: Record<StallReason, ResolutionAction[]> = {
  uncaptured_payment: ["route_payment_team"],
  oversold_inventory: ["route_inventory_team"],
  carrier_exception: ["refund_direct", "escalate"],
  bad_address: ["route_address_correction"],
};

export function isValidActionForStallReason(
  stallReason: StallReason,
  action: ResolutionAction,
): boolean {
  return VALID_ACTIONS_BY_STALL_REASON[stallReason].includes(action);
}

export function isRefundAction(action: ResolutionAction): boolean {
  return action === "refund_direct" || action === "escalate";
}

export function isRouteAction(action: ResolutionAction): boolean {
  return (
    action === "route_payment_team" ||
    action === "route_inventory_team" ||
    action === "route_address_correction"
  );
}

export const ROUTE_ACTION_BY_STALL_REASON: Partial<Record<StallReason, ResolutionAction>> = {
  uncaptured_payment: "route_payment_team",
  oversold_inventory: "route_inventory_team",
  bad_address: "route_address_correction",
};
