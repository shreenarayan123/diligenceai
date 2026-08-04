# Product Decisions, Assumptions & Exclusions

## The problem, and who it's for

Ops agents currently check payment, inventory, and fulfillment separately to
figure out why an order stalled, then escalate to an engineer to fix it. This
MCP lets a **Tier-1/2 Order Operations Agent** diagnose and resolve stalls
themselves via an AI client — with no DB access and no authority to freely
mutate payment, inventory, fulfillment, or address state. That authority
boundary shaped both the narrow write surface and the tool-output wording.


## The refund gate

Direct refund executes only if **all** hold: amount ≤ $150, amount ≤ paid
amount, order ≤ 30 days old, risk score < 70, carrier exception verified, no
prior refund at this amount. Any failure → escalated, never partially
attempted. Thresholds came from the client; the enforcement mechanism and the
escalate-not-block-silently behavior were mine.


## Idempotency vs. the order-status guard

Two different protections: `idempotency_key` uniqueness only catches a
literal same-key retry. The order-status check (run first, independent of
the key) is what actually blocks a *new* call — different session, different
key — against an already-resolved order. This surfaced during testing: the
guard was already correct, but its error was a bare status string rather
than naming the prior resolution — fixed so callers get a specific answer.

## Assumptions

- Synthetic data only, no real credentials.
- No frontend/auth/CI — the MCP is the product surface, the AI client is the UI.
- `carrierExceptionVerified` is trusted as given (would come from a carrier
  webhook in production).
- Verification focuses on gate boundaries, idempotency, and status-guard
  correctness over broad coverage, per the assignment's own scope guidance.

## Explicitly out of scope

- **Delivering the decision.** `executed`/`escalated`/`routed` are recorded
  decisions, not delivery — no real payment call, no email/ticket sent. In
  production this would be an outbox event consumed asynchronously.
- **A tool for humans to act on an escalation** — assumed to happen outside
  this MCP.
- **Configurable refund policy** — thresholds are hardcoded per the finalized
  spec, not stored in a policy table.
- Real payment/3PL integration, frontend, auth, CI/CD — per the assignment's
  own stated boundaries.
