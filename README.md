# QueueMender × ShelfLife

**Safe side effects for agents.** QueueMender is a durable job ledger that sits
between an agent and the real world: every side-effecting action is a job with
an idempotency key, a human approval gate, a deterministic retry policy, an
append-only audit trail, and rollback. ShelfLife is the demo adapter plugged
into it: food-bank expiry allocation (FEFO) that never double-allocates a lot
and never serves a household an allergen it avoids.

Built for **Agentic Product (Unstop)** — kickoff Dec 26, 2026 11:00 IST,
submission Dec 27, 2026 23:59 IST. The adapter is deliberately thin
(`plan / apply / compensate`) so the Dec 26 brief can swap the domain without
touching the engine.

## Run it

Zero dependencies, no build step.

```bash
# any static server, e.g.
python3 -m http.server 8000   # then open http://localhost:8000
# tests (Node 18+)
node tests/test_queuemender.mjs
```

Opening `index.html` via `file://` may block ES modules in some browsers —
use a static server.

## What the engine guarantees (and how)

| Guarantee | Mechanism |
|---|---|
| Duplicate webhooks / retries never double-apply | Mandatory **idempotency key** per job; re-enqueue returns the existing job and audits `job.duplicate_suppressed` |
| Nothing irreversible runs unapproved | Side-effecting jobs start `awaiting_approval`; `run()` refuses until a human approves. Rejected jobs never run |
| Retries are policy, not vibes | **Retry classifier**: 429/5xx/timeout → retryable (exp. backoff, max 3 attempts); 400/401/403/404 → terminal; 409/unknown → **quarantine** for a human. The agent never decides |
| Every action is accountable | **Append-only audit**, hash-chained (FNV-1a checksum — tamper-evident demo, *not* cryptographic). No update/delete API; tampering breaks `verifyAudit()` |
| Crashes leave no partial state | Snapshot before `apply`; any throw restores lots/requests/allocations exactly, then classifies |
| Undo is a first-class operation | **Rollback** of a succeeded job: adapter `compensate()` releases allocations + snapshot restore, audited |
| Survives reload | Ledger persisted to `localStorage` (`queuemender.v1`); idempotency and audit chain survive reload |

## ShelfLife adapter rules

- **FEFO**: earliest-expiry lots allocated first (less food wasted).
- **Allergen-safe**: a lot containing an allergen the household avoids is never allocated to them.
- **Expired lots are never allocated.**
- **No lot allocated twice**: apply-time re-validation; over-allocation → 409 → quarantine, state untouched.
- Partial fulfilment is flagged with exact shortfall (`unmet`), never silently dropped.
- `checkInvariants()` verifies all of the above over live state; the UI shows it continuously.

## Honest scope

- Single-browser demo: "durable" means this device's `localStorage`, not a server or database.
- Lots/households are **sample data**, labelled in the UI. No real food bank, users, or traction.
- Audit checksum is FNV-1a, **not** a cryptographic signature.
- No LLM/agent is wired in; QueueMender is the safety layer an agent would call.
  The adapter contract is the integration point.
- Backoff has no jitter (deterministic for reproducible audits/tests); production would add it.

## Files

- `core.mjs` — engine + ShelfLife adapter + invariant checker (browser & Node)
- `app.js`, `index.html`, `style.css`, `logo.svg` — zero-dep UI with duplicate-webhook,
  crash+rollback demos and an in-app self-test
- `tests/test_queuemender.mjs` — 14 Node tests, all passing at build time
- `SUBMISSION.md` — submission text + demo script
