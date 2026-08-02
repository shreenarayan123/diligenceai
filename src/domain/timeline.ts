import type pg from "pg";

export interface TimelineEvent {
  event_type: "payment" | "inventory_reservation" | "fulfillment_event" | "resolution";
  event_time: Date;
  detail: Record<string, unknown>;
}

/**
 * Merges payments, inventory_reservations, fulfillment_events, and
 * resolutions for one order into a single chronological log.
 *
 * Data-model note: per spec, `payments` and `inventory_reservations` carry
 * no "attempted at" timestamp of their own (payments only has `captured_at`,
 * which is null for a failed/pending attempt; inventory_reservations has no
 * timestamp at all). Rows lacking a real timestamp fall back to the order's
 * `created_at` so they still appear in the log, with `event_time_is_estimate:
 * true` flagging that the ordering among same-fallback rows isn't exact.
 */
export async function getOrderTimeline(
  client: pg.PoolClient,
  orderId: string,
): Promise<TimelineEvent[]> {
  const { rows } = await client.query<{
    event_type: TimelineEvent["event_type"];
    event_time: Date;
    event_time_is_estimate: boolean;
    detail: Record<string, unknown>;
  }>(
    `
    select
      'payment' as event_type,
      coalesce(p.captured_at, o.created_at) as event_time,
      (p.captured_at is null) as event_time_is_estimate,
      jsonb_build_object(
        'id', p.id, 'status', p.status, 'amount', p.amount, 'captured_at', p.captured_at
      ) as detail
    from payments p
    join orders o on o.id = p.order_id
    where p.order_id = $1

    union all

    select
      'inventory_reservation' as event_type,
      o.created_at as event_time,
      true as event_time_is_estimate,
      jsonb_build_object(
        'id', r.id, 'sku', r.sku, 'requested_qty', r.requested_qty,
        'reserved_qty', r.reserved_qty, 'status', r.status
      ) as detail
    from inventory_reservations r
    join orders o on o.id = r.order_id
    where r.order_id = $1

    union all

    select
      'fulfillment_event' as event_type,
      f.occurred_at as event_time,
      false as event_time_is_estimate,
      jsonb_build_object(
        'id', f.id, 'carrier', f.carrier, 'status', f.status, 'exception_code', f.exception_code
      ) as detail
    from fulfillment_events f
    where f.order_id = $1

    union all

    select
      'resolution' as event_type,
      res.created_at as event_time,
      false as event_time_is_estimate,
      jsonb_build_object(
        'id', res.id, 'action_type', res.action_type, 'outcome', res.outcome,
        'amount', res.amount, 'escalation_id', res.escalation_id
      ) as detail
    from resolutions res
    where res.order_id = $1

    order by event_time asc
    `,
    [orderId],
  );

  return rows.map((r) => ({
    event_type: r.event_type,
    event_time: r.event_time,
    detail: { ...r.detail, event_time_is_estimate: r.event_time_is_estimate },
  }));
}
