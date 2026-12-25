# Submission — Agentic Product (Unstop)
Kickoff Dec 26, 2026 11:00 IST · Submit by Dec 27, 2026 23:59 IST
NOTE: verify exact fields/format on the Unstop page at kickoff; swap ShelfLife
adapter if the Dec 26 brief names a different domain (engine stays).

## Title
QueueMender × ShelfLife — safe side effects for agents

## One-liner
A durable job ledger between your agent and the real world: idempotency keys,
human approval before irreversible actions, deterministic retries, append-only
audit, and rollback — demoed on food-bank expiry allocation that never
double-allocates a lot or serves an allergen.

## Problem
Agents are good at deciding and bad at consequences. A duplicated webhook, a
retry after a timeout, or a crash mid-action silently double-books, double-pays,
or half-applies. Most agent demos have no answer for "what if this runs twice?"
or "undo that."

## Solution
QueueMender makes every side effect a job in a durable ledger:
1. **Idempotency keys** — same key, same job; duplicates suppressed + audited.
2. **Approval gate** — side-effecting jobs cannot run until a human approves.
3. **Retry classifier** — policy decides retryable / terminal / quarantine;
   unknown failures quarantine instead of blind-retrying. Max 3 attempts, exp. backoff.
4. **Append-only audit** — hash-chained entries, no update/delete API, tamper-evident.
5. **Crash safety + rollback** — snapshot before apply; crash restores exact prior
   state; succeeded jobs roll back via adapter compensation.

ShelfLife adapter (thin `plan/apply/compensate`): FEFO food-bank allocation,
allergen-safe, expired lots skipped, over-allocation quarantined, shortfalls
reported exactly. Invariants checked continuously in the UI.

## Proof
- `node tests/test_queuemender.mjs` — 14/14 tests pass (classifier, idempotency,
  approval gate, FEFO/allergen/expired/partial, no-double-alloc, crash restore,
  rollback, audit tamper detection, reload durability, quarantine paths).
- In-app self-test button runs 10 checks on an isolated ledger.
- Duplicate-webhook and crash+rollback demos are one click each in the UI.

## Honest limits
Single-browser demo (localStorage durability, sample data, FNV-1a checksum not
crypto, no LLM wired in — this is the safety layer an agent calls). No users or
traction claimed.

## Demo script (90 seconds)
1. (0:00) "Agents double-apply things. QueueMender is the ledger that stops that."
   Show stats cards + invariant ✓.
2. (0:10) Click **Enqueue allocation job** → job sits `awaiting_approval`.
   "Side effects never run unapproved." Approve → Run.
3. (0:30) Show allocations: rice FEFO 40+10 across two lots; peanut-allergic
   household got nothing unsafe (shortfall flagged); expired bread untouched;
   milk partial 24/30 flagged. Invariants still ✓.
4. (0:50) **Duplicate webhook demo** → same key twice, one job, suppression in audit.
5. (1:05) **Crash + rollback demo** → allocations applied, process "dies" (503),
   classifier says retryable, active allocations unchanged, zero partial state.
   Run the retry → succeeds cleanly.
6. (1:20) Rollback a succeeded job → lots released, requests reopened.
   Scroll audit trail: hash-chained, chain verified.
7. (1:30) "Swap the adapter, keep the safety. That's QueueMender."

## Links (fill at submission)
- Repo: TBD
- Live demo: TBD
- Video: TBD
