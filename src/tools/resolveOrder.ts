import type pg from "pg";
import { withTransaction } from "../db.js";
import { isRefundAction, isRouteAction, isValidActionForStallReason } from "../domain/actions.js";
import { fetchCustomer, fetchOrderForUpdate } from "../domain/orders.js";
import { evaluateRefundGate, type RefundGateChecks } from "../domain/refundGate.js";
import type { ResolutionAction, ResolutionRow } from "../types.js";

export interface ResolveOrderInput {
  order_id: string;
  action: ResolutionAction;
  idempotency_key: string;
  amount?: number;
}

export type ResolveOrderResult =
  | {
      ok: true;
      replayed: boolean;
      resolution: ResolutionRow;
      gate_checks?: RefundGateChecks;
      failed_conditions?: string[];
    }
  | { ok: false; error: string };

const ACTOR = "mcp:resolve_order";

async function selectByIdempotencyKey(
  client: pg.PoolClient,
  idempotencyKey: string,
): Promise<ResolutionRow | undefined> {
  const { rows } = await client.query<ResolutionRow>(
    `select * from resolutions where idempotency_key = $1`,
    [idempotencyKey],
  );
  return rows[0];
}

export async function resolveOrder(input: ResolveOrderInput): Promise<ResolveOrderResult> {
  const { order_id, action, idempotency_key } = input;

  if (isRefundAction(action) && (input.amount === undefined || input.amount === null)) {
    return { ok: false, error: `amount is required for action '${action}'` };
  }
  if (!isRefundAction(action) && input.amount !== undefined && input.amount !== null) {
    return { ok: false, error: `amount must not be provided for action '${action}'` };
  }
  if (input.amount !== undefined && input.amount !== null && input.amount <= 0) {
    return { ok: false, error: "amount must be a positive number" };
  }

  return withTransaction(async (client) => {
    // Invariant 3, fast path: this idempotency_key was already fully processed.
    const existing = await selectByIdempotencyKey(client, idempotency_key);
    if (existing) {
      return { ok: true, replayed: true, resolution: existing };
    }

    // Lock the order so concurrent resolve_order calls on the *same order*
    // (whether same idempotency_key or not) serialize on this transaction.
    // A concurrent call sharing our idempotency_key will block here (both
    // lock the same order row) until the winner commits.
    const order = await fetchOrderForUpdate(client, order_id);
    if (!order) {
      return { ok: false, error: `order ${order_id} not found` };
    }

    // Re-check after acquiring the lock: if we just blocked behind another
    // transaction that used this same idempotency_key, its committed row is
    // now visible even though our pre-lock check above missed it.
    const raceWinner = await selectByIdempotencyKey(client, idempotency_key);
    if (raceWinner) {
      return { ok: true, replayed: true, resolution: raceWinner };
    }

    if (order.status !== "stalled") {
      // Identify which resolution actually caused the terminal transition,
      // so a caller retrying with a fresh/different idempotency_key (not a
      // literal retry, but e.g. a new session unaware the order is done)
      // gets a precise answer instead of a bare status string.
      const { rows: terminalRows } = await client.query<ResolutionRow>(
        `select * from resolutions where order_id = $1 and outcome in ('executed', 'routed')
         order by created_at desc limit 1`,
        [order_id],
      );
      const terminal = terminalRows[0];
      return {
        ok: false,
        error: terminal
          ? `order ${order_id} was already resolved via resolution ${terminal.id} ` +
            `(action_type='${terminal.action_type}', outcome='${terminal.outcome}')`
          : `order ${order_id} is not in a stalled state (status='${order.status}')`,
      };
    }
    if (!order.stall_reason) {
      return { ok: false, error: `order ${order_id} has no stall_reason recorded` };
    }
    if (!isValidActionForStallReason(order.stall_reason, action)) {
      return {
        ok: false,
        error: `action '${action}' is not valid for stall_reason '${order.stall_reason}'`,
      };
    }

    const customer = await fetchCustomer(client, order.customer_id);
    if (!customer) {
      return { ok: false, error: `customer ${order.customer_id} not found` };
    }

    const beforeState = { status: order.status, stall_reason: order.stall_reason };

    // --- refund_direct: run the five-condition gate -----------------------
    if (action === "refund_direct") {
      const amount = input.amount!;
      const gate = await evaluateRefundGate(client, { order, customer, amount });

      if (!gate.checks.noPriorRefundAtAmount) {
        // A refund_direct resolution already exists for this order+amount
        // (executed or escalated). The partial unique index forbids a second
        // one, so surface that prior outcome rather than attempting a
        // duplicate insert under a fresh idempotency_key.
        const { rows } = await client.query<ResolutionRow>(
          `select * from resolutions
           where order_id = $1 and action_type = 'refund_direct' and amount = $2
           limit 1`,
          [order_id, amount],
        );
        return {
          ok: true,
          replayed: true,
          resolution: rows[0]!,
          gate_checks: gate.checks,
          failed_conditions: gate.failedConditions,
        };
      }

      if (gate.passed) {
        const inserted = await tryInsertResolution(client, {
          order_id,
          action_type: "refund_direct",
          outcome: "executed",
          idempotency_key,
          amount,
        });
        if (!inserted) {
          const raced = await selectByIdempotencyKey(client, idempotency_key);
          return { ok: true, replayed: true, resolution: raced! };
        }

        await client.query(`update orders set status = 'resolved' where id = $1`, [order_id]);
        await insertAuditLog(client, order_id, beforeState, { status: "resolved" });

        return {
          ok: true,
          replayed: false,
          resolution: inserted,
          gate_checks: gate.checks,
        };
      }

      return escalate(client, {
        order_id,
        action_type: "refund_direct",
        idempotency_key,
        amount,
        reason: `direct-refund gate failed: ${gate.failedConditions.join(", ")}`,
        beforeState,
        gateChecks: gate.checks,
        failedConditions: gate.failedConditions,
      });
    }

    // --- escalate: agent-forced escalation, gate not evaluated -------------
    if (action === "escalate") {
      const amount = input.amount!;
      return escalate(client, {
        order_id,
        action_type: "escalate",
        idempotency_key,
        amount,
        reason: "agent-requested escalation",
        beforeState,
      });
    }

    // --- route_*: non-mutating handoff to owning team -----------------------
    if (isRouteAction(action)) {
      const inserted = await tryInsertResolution(client, {
        order_id,
        action_type: action,
        outcome: "routed",
        idempotency_key,
        amount: null,
      });
      if (!inserted) {
        const raced = await selectByIdempotencyKey(client, idempotency_key);
        return { ok: true, replayed: true, resolution: raced! };
      }

      await client.query(
        `update orders set status = 'routed_for_review' where id = $1`,
        [order_id],
      );
      await insertAuditLog(client, order_id, beforeState, { status: "routed_for_review" });

      return { ok: true, replayed: false, resolution: inserted };
    }

    return { ok: false, error: `unknown action '${action}'` };
  });
}

async function escalate(
  client: pg.PoolClient,
  params: {
    order_id: string;
    action_type: "refund_direct" | "escalate";
    idempotency_key: string;
    amount: number;
    reason: string;
    beforeState: Record<string, unknown>;
    gateChecks?: RefundGateChecks;
    failedConditions?: string[];
  },
): Promise<ResolveOrderResult> {
  const inserted = await tryInsertResolution(client, {
    order_id: params.order_id,
    action_type: params.action_type,
    outcome: "escalated",
    idempotency_key: params.idempotency_key,
    amount: params.amount,
  });
  if (!inserted) {
    const raced = await selectByIdempotencyKey(client, params.idempotency_key);
    return { ok: true, replayed: true, resolution: raced! };
  }

  const { rows: escalationRows } = await client.query<{ id: string }>(
    `insert into escalations (resolution_id, reason, status)
     values ($1, $2, 'pending_manager_approval')
     returning id`,
    [inserted.id, params.reason],
  );
  const escalationId = escalationRows[0]!.id;

  await client.query(`update resolutions set escalation_id = $1 where id = $2`, [
    escalationId,
    inserted.id,
  ]);

  // orders.status is intentionally left as 'stalled' -- escalation does not
  // transition the order.
  await insertAuditLog(client, params.order_id, params.beforeState, {
    status: "stalled",
    escalation_created: escalationId,
  });

  return {
    ok: true,
    replayed: false,
    resolution: { ...inserted, escalation_id: escalationId },
    gate_checks: params.gateChecks,
    failed_conditions: params.failedConditions,
  };
}

async function tryInsertResolution(
  client: pg.PoolClient,
  row: {
    order_id: string;
    action_type: ResolutionAction;
    outcome: "executed" | "escalated" | "routed";
    idempotency_key: string;
    amount: number | null;
  },
): Promise<ResolutionRow | undefined> {
  const { rows } = await client.query<ResolutionRow>(
    `insert into resolutions (order_id, action_type, outcome, idempotency_key, amount)
     values ($1, $2, $3, $4, $5)
     on conflict (idempotency_key) do nothing
     returning *`,
    [row.order_id, row.action_type, row.outcome, row.idempotency_key, row.amount],
  );
  return rows[0];
}

async function insertAuditLog(
  client: pg.PoolClient,
  orderId: string,
  beforeState: Record<string, unknown>,
  afterState: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `insert into audit_log (order_id, actor, before_state, after_state)
     values ($1, $2, $3, $4)`,
    [orderId, ACTOR, JSON.stringify(beforeState), JSON.stringify(afterState)],
  );
}
