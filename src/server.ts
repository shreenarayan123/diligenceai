import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { listOrdersNeedingAttention } from "./tools/listOrdersNeedingAttention.js";
import { getOrderTimeline } from "./tools/getOrderTimeline.js";
import { diagnoseStalledOrder } from "./tools/diagnoseStalledOrder.js";
import { resolveOrder } from "./tools/resolveOrder.js";

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

export function createServer(): McpServer {
  const server = new McpServer({
    name: "stuck-order-triage-mcp",
    version: "1.0.0",
  });

  server.registerTool(
    "list_orders_needing_attention",
    {
      title: "List orders needing attention",
      description:
        "Read-only. Returns stalled orders (status='stalled', past sla_deadline) grouped by stall_reason.",
      inputSchema: {},
    },
    async () => json(await listOrdersNeedingAttention()),
  );

  server.registerTool(
    "get_order_timeline",
    {
      title: "Get order timeline",
      description:
        "Read-only. Returns a merged, chronologically ordered event log across payments, " +
        "inventory_reservations, fulfillment_events, and resolutions for one order.",
      inputSchema: {
        order_id: z.string().uuid().describe("The order's id"),
      },
    },
    async ({ order_id }) => json(await getOrderTimeline(order_id)),
  );

  server.registerTool(
    "diagnose_stalled_order",
    {
      title: "Diagnose stalled order",
      description:
        "Read-only. Returns the order's stall_reason, supporting timeline evidence, and the " +
        "set of remediation actions valid for its current state.",
      inputSchema: {
        order_id: z.string().uuid().describe("The order's id"),
      },
    },
    async ({ order_id }) => json(await diagnoseStalledOrder(order_id)),
  );

  server.registerTool(
    "resolve_order",
    {
      title: "Resolve order",
      description:
        "The only write tool. Executes a policy-gated direct refund, creates a manager-approval " +
        "escalation, or routes the order to the owning team as a non-mutating review ticket. " +
        "action must be one of: refund_direct, escalate (carrier_exception only), " +
        "route_payment_team (uncaptured_payment), route_inventory_team (oversold_inventory), " +
        "route_address_correction (bad_address). idempotency_key is required and must be unique " +
        "per logical attempt -- retrying with the same key returns the original outcome and never " +
        "performs the action twice. amount is required for refund_direct/escalate and must be " +
        "omitted otherwise.",
      inputSchema: {
        order_id: z.string().uuid().describe("The order's id"),
        action: z.enum([
          "refund_direct",
          "escalate",
          "route_payment_team",
          "route_inventory_team",
          "route_address_correction",
        ]),
        idempotency_key: z
          .string()
          .min(1)
          .describe("Unique key for this logical resolution attempt; retries must reuse it"),
        amount: z
          .number()
          .positive()
          .optional()
          .describe("Required for refund_direct/escalate, omitted for route_* actions"),
      },
    },
    async ({ order_id, action, idempotency_key, amount }) =>
      json(await resolveOrder({ order_id, action, idempotency_key, amount })),
  );

  return server;
}
