-- Stuck-Order Triage MCP -- core schema
-- Synthetic data only. Money columns use numeric(12,2).
-- Note: no begin/commit here -- the migration runner (scripts/lib/runMigrations.ts)
-- wraps each file's execution in its own transaction.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

create type order_status as enum ('active', 'stalled', 'resolved', 'routed_for_review');

create type stall_reason as enum (
  'uncaptured_payment',
  'oversold_inventory',
  'carrier_exception',
  'bad_address'
);

create type payment_status as enum ('pending', 'succeeded', 'failed', 'refunded');

create type reservation_status as enum ('reserved', 'partial', 'oversold', 'released');

-- 'exception_verified' / 'exception_unverified' distinguish a carrier exception
-- that support has confirmed against carrier records vs. one still unconfirmed.
-- This is the field the direct-refund gate reads for the "carrier exception is
-- verified" condition.
create type fulfillment_status as enum (
  'label_created',
  'in_transit',
  'out_for_delivery',
  'delivered',
  'exception_unverified',
  'exception_verified'
);

create type resolution_action as enum (
  'refund_direct',
  'escalate',
  'route_payment_team',
  'route_inventory_team',
  'route_address_correction'
);

create type resolution_outcome as enum ('executed', 'escalated', 'routed');

create type escalation_status as enum ('pending_manager_approval', 'approved', 'rejected');

-- ---------------------------------------------------------------------------
-- Core entities
-- ---------------------------------------------------------------------------

create table customers (
  id uuid primary key default gen_random_uuid(),
  risk_score int not null check (risk_score between 0 and 100),
  created_at timestamptz not null default now()
);

create table orders (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references customers(id),
  status order_status not null default 'active',
  stall_reason stall_reason,
  total_amount numeric(12, 2) not null check (total_amount >= 0),
  paid_amount numeric(12, 2) not null default 0 check (paid_amount >= 0),
  created_at timestamptz not null default now(),
  sla_deadline timestamptz not null,
  -- stall_reason is only meaningful once an order has stalled or moved past it
  constraint stall_reason_requires_stalled_or_later check (
    (status = 'active' and stall_reason is null)
    or (status in ('stalled', 'resolved', 'routed_for_review') and stall_reason is not null)
  )
);

create index idx_orders_status on orders(status);
create index idx_orders_stall_reason on orders(stall_reason);
create index idx_orders_customer_id on orders(customer_id);

create table payments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id),
  status payment_status not null,
  amount numeric(12, 2) not null check (amount >= 0),
  captured_at timestamptz
);

create index idx_payments_order_id on payments(order_id);

create table inventory_reservations (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id),
  sku text not null,
  requested_qty int not null check (requested_qty > 0),
  reserved_qty int not null check (reserved_qty >= 0),
  status reservation_status not null
);

create index idx_inventory_reservations_order_id on inventory_reservations(order_id);

create table fulfillment_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id),
  carrier text not null,
  status fulfillment_status not null,
  exception_code text,
  occurred_at timestamptz not null default now()
);

create index idx_fulfillment_events_order_id on fulfillment_events(order_id);
create index idx_fulfillment_events_order_id_occurred_at on fulfillment_events(order_id, occurred_at desc);

create table addresses (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references orders(id),
  validated boolean not null,
  validation_error text
);

-- ---------------------------------------------------------------------------
-- Resolutions / escalations / audit
-- ---------------------------------------------------------------------------

create table resolutions (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id),
  action_type resolution_action not null,
  outcome resolution_outcome not null,
  idempotency_key text not null unique,
  amount numeric(12, 2) check (amount is null or amount >= 0),
  escalation_id uuid,
  created_at timestamptz not null default now(),
  -- invariant: amount required iff the action pertains to a refund
  constraint amount_required_for_refund_actions check (
    (action_type in ('refund_direct', 'escalate') and amount is not null)
    or (action_type not in ('refund_direct', 'escalate') and amount is null)
  ),
  -- invariant: an 'executed' outcome is only valid for refund_direct
  constraint executed_only_for_refund_direct check (
    outcome != 'executed' or action_type = 'refund_direct'
  )
  -- Note: "escalation_id is set iff outcome = 'escalated'" is enforced at the
  -- application layer (src/tools/resolveOrder.ts), not as a CHECK constraint
  -- here. resolutions.escalation_id and escalations.resolution_id form a
  -- genuine circular reference (escalations.resolution_id is not-null, so
  -- resolutions must be inserted first, transiently with escalation_id
  -- null); Postgres CHECK constraints (unlike FK/UNIQUE) cannot be declared
  -- DEFERRABLE, so a same-statement CHECK here would reject that valid
  -- intermediate state.
);

create index idx_resolutions_order_id on resolutions(order_id);

-- Invariant 2: prevents a second direct refund for the same order at the same
-- amount (covers both an executed refund and a prior escalated attempt at
-- that exact amount -- the app-level gate check mirrors this before insert).
create unique index uq_resolutions_refund_direct_order_amount
  on resolutions(order_id, action_type, amount)
  where action_type = 'refund_direct';

create table escalations (
  id uuid primary key default gen_random_uuid(),
  resolution_id uuid not null unique references resolutions(id),
  reason text not null,
  status escalation_status not null default 'pending_manager_approval',
  resolved_by text,
  resolved_at timestamptz,
  human_outcome text,
  constraint resolved_fields_match_status check (
    (status = 'pending_manager_approval' and resolved_by is null and resolved_at is null)
    or (status in ('approved', 'rejected') and resolved_by is not null and resolved_at is not null)
  )
);

alter table resolutions
  add constraint fk_resolutions_escalation foreign key (escalation_id) references escalations(id);

create table audit_log (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id),
  actor text not null,
  before_state jsonb not null,
  after_state jsonb not null,
  created_at timestamptz not null default now()
);

create index idx_audit_log_order_id on audit_log(order_id);
