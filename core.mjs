// QueueMender core — durable job ledger for agentic side effects.
// Zero dependencies. Runs in browser (ES module) and Node (tests).
// Honest scope: single-browser demo. "Durable" = localStorage on this device,
// not a server. Audit chain uses an FNV-1a checksum (tamper-evident demo,
// NOT cryptographic). No network calls are made anywhere in this file.

export const LEDGER_KEY = "queuemender.v1";

// ---------- checksum (FNV-1a, not crypto) ----------
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// ---------- retry classifier ----------
// Decides, deterministically, whether a failed attempt may be retried.
// The agent/LLM never decides this — policy does.
export function classifyError(err = {}) {
  const status = err.status ?? null;
  const code = String(err.code || "").toLowerCase();
  if (code === "validation" || status === 400 || status === 422)
    return { verdict: "terminal", reason: "validation error will not fix itself" };
  if (status === 401 || status === 403)
    return { verdict: "terminal", reason: "auth failure — fix credentials, do not retry" };
  if (status === 404)
    return { verdict: "terminal", reason: "target not found" };
  if (status === 409)
    return { verdict: "quarantine", reason: "conflict — a human must reconcile state first" };
  if (status === 429)
    return { verdict: "retryable", reason: "rate limited" };
  if (status !== null && status >= 500 && status < 600)
    return { verdict: "retryable", reason: "upstream server error" };
  if (["timeout", "network", "econnreset", "etimedout", "fetch_failed"].includes(code))
    return { verdict: "retryable", reason: "transient transport failure" };
  if (code === "poison" || code === "unknown_side_effect")
    return { verdict: "quarantine", reason: "unknown side-effect state — never blind-retry" };
  return { verdict: "quarantine", reason: "unclassified failure — quarantine, do not guess" };
}

// Exponential backoff with cap. Deterministic (no jitter) so tests and
// audits reproduce exactly; a production version would add jitter.
export function backoffMs(attempt, base = 1000, cap = 60000) {
  return Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
}

export const MAX_ATTEMPTS = 3;

// ---------- storage ----------
export function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}
export function browserStorage() {
  try {
    const t = "__qm_probe__";
    localStorage.setItem(t, "1");
    localStorage.removeItem(t);
    return localStorage;
  } catch {
    return memoryStorage(); // private mode etc. — labelled in UI
  }
}

// ---------- ledger ----------
let seq = 0;
function nextId(prefix, now) {
  seq += 1;
  return `${prefix}_${now.toString(36)}_${seq.toString(36)}`;
}

export class Ledger {
  constructor(storage = memoryStorage(), now = () => Date.now()) {
    this.storage = storage;
    this.now = now;
    this.state = { jobs: [], audit: [], lots: [], requests: [], allocations: [] };
    this.load();
  }

  load() {
    try {
      const raw = this.storage.getItem(LEDGER_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.jobs) && Array.isArray(parsed.audit))
          this.state = parsed;
      }
    } catch { /* corrupted storage -> start clean, never crash the demo */ }
    return this.state;
  }

  save() {
    this.storage.setItem(LEDGER_KEY, JSON.stringify(this.state));
  }

  reset(seed = {}) {
    this.state = {
      jobs: [], audit: [],
      lots: structuredClone(seed.lots || []),
      requests: structuredClone(seed.requests || []),
      allocations: [],
    };
    this.audit("ledger.reset", { lots: this.state.lots.length, requests: this.state.requests.length });
    this.save();
  }

  // Append-only audit: entries are frozen, hash-chained to the previous one.
  // There is deliberately no update/delete API.
  audit(type, detail = {}) {
    const prev = this.state.audit[this.state.audit.length - 1];
    const entry = {
      seq: this.state.audit.length + 1,
      ts: new Date(this.now()).toISOString(),
      type,
      detail,
      prev: prev ? prev.hash : "genesis",
    };
    entry.hash = fnv1a(JSON.stringify([entry.seq, entry.ts, entry.type, entry.detail, entry.prev]));
    this.state.audit.push(Object.freeze(entry));
    return entry;
  }

  verifyAudit() {
    let prev = "genesis";
    for (const e of this.state.audit) {
      if (e.prev !== prev) return { ok: false, at: e.seq, why: "broken link" };
      const h = fnv1a(JSON.stringify([e.seq, e.ts, e.type, e.detail, e.prev]));
      if (h !== e.hash) return { ok: false, at: e.seq, why: "hash mismatch (tampered)" };
      prev = e.hash;
    }
    return { ok: true, entries: this.state.audit.length };
  }

  // Idempotent enqueue: same idempotency key -> same job, never a duplicate.
  enqueue({ type, payload = {}, idempotencyKey, sideEffect = true }) {
    if (!type) throw new Error("job type required");
    if (!idempotencyKey) throw new Error("idempotencyKey required — no key, no job");
    const existing = this.state.jobs.find((j) => j.idempotencyKey === idempotencyKey);
    if (existing) {
      this.audit("job.duplicate_suppressed", { jobId: existing.id, idempotencyKey });
      this.save();
      return { job: existing, duplicate: true };
    }
    const job = {
      id: nextId("job", this.now()),
      type, payload, idempotencyKey, sideEffect,
      status: sideEffect ? "awaiting_approval" : "queued",
      attempts: 0, maxAttempts: MAX_ATTEMPTS,
      createdAt: new Date(this.now()).toISOString(),
      history: [],
      result: null, snapshot: null,
    };
    this.state.jobs.push(job);
    this.audit("job.enqueued", { jobId: job.id, type, idempotencyKey, sideEffect });
    this.save();
    return { job, duplicate: false };
  }

  getJob(id) { return this.state.jobs.find((j) => j.id === id) || null; }

  // Approval gate: side-effecting jobs cannot run until a human approves.
  approve(jobId, by = "human") {
    const job = this.mustJob(jobId);
    if (job.status !== "awaiting_approval")
      return { ok: false, why: `cannot approve from status ${job.status}` };
    job.status = "queued";
    job.history.push({ ts: new Date(this.now()).toISOString(), event: "approved", by });
    this.audit("job.approved", { jobId, by });
    this.save();
    return { ok: true, job };
  }

  reject(jobId, by = "human", reason = "") {
    const job = this.mustJob(jobId);
    if (job.status !== "awaiting_approval")
      return { ok: false, why: `cannot reject from status ${job.status}` };
    job.status = "rejected";
    job.history.push({ ts: new Date(this.now()).toISOString(), event: "rejected", by, reason });
    this.audit("job.rejected", { jobId, by, reason });
    this.save();
    return { ok: true, job };
  }

  mustJob(id) {
    const job = this.getJob(id);
    if (!job) throw new Error(`unknown job ${id}`);
    return job;
  }

  // Run one job through an adapter: { name, plan(state,payload), apply(state,plan), compensate(state,plan) }
  // Snapshot is taken before apply so rollback can restore exact prior state.
  run(jobId, adapter) {
    const job = this.mustJob(jobId);
    if (job.status === "awaiting_approval")
      return { ok: false, blocked: "approval_gate", why: "side-effecting job needs human approval first" };
    if (job.status !== "queued" && job.status !== "retry_scheduled")
      return { ok: false, blocked: "status", why: `cannot run from status ${job.status}` };

    job.attempts += 1;
    job.snapshot = structuredClone({
      lots: this.state.lots, requests: this.state.requests, allocations: this.state.allocations,
    });
    try {
      const plan = adapter.plan(this.state, job.payload);
      const result = adapter.apply(this.state, plan, job);
      job.plan = plan;
      job.result = result;
      job.status = "succeeded";
      job.history.push({ ts: new Date(this.now()).toISOString(), event: "succeeded", attempt: job.attempts });
      this.audit("job.succeeded", { jobId, adapter: adapter.name, attempt: job.attempts, summary: result.summary || null });
      this.save();
      return { ok: true, job, result };
    } catch (err) {
      // Partial apply must never leak: restore snapshot before classifying.
      this.restoreSnapshot(job);
      const cls = classifyError(err);
      job.history.push({ ts: new Date(this.now()).toISOString(), event: "failed", attempt: job.attempts, error: String(err.message || err), ...cls });
      if (cls.verdict === "retryable" && job.attempts < job.maxAttempts) {
        job.status = "retry_scheduled";
        job.nextRetryMs = backoffMs(job.attempts);
      } else if (cls.verdict === "quarantine") {
        job.status = "quarantined";
      } else {
        job.status = "failed_terminal";
      }
      this.audit("job.failed", { jobId, attempt: job.attempts, verdict: cls.verdict, reason: cls.reason, status: job.status });
      this.save();
      return { ok: false, job, classification: cls, error: String(err.message || err) };
    }
  }

  restoreSnapshot(job) {
    if (!job.snapshot) return;
    this.state.lots = structuredClone(job.snapshot.lots);
    this.state.requests = structuredClone(job.snapshot.requests);
    this.state.allocations = structuredClone(job.snapshot.allocations);
  }

  // Rollback a succeeded job: adapter compensation + exact snapshot restore.
  rollback(jobId, adapter, by = "human") {
    const job = this.mustJob(jobId);
    if (job.status !== "succeeded")
      return { ok: false, why: `only succeeded jobs roll back (status ${job.status})` };
    let compensation = null;
    if (adapter && adapter.compensate && job.plan)
      compensation = adapter.compensate(this.state, job.plan, job);
    this.restoreSnapshot(job);
    job.status = "rolled_back";
    job.history.push({ ts: new Date(this.now()).toISOString(), event: "rolled_back", by });
    this.audit("job.rolled_back", { jobId, by, compensation });
    this.save();
    return { ok: true, job, compensation };
  }

  stats() {
    const by = {};
    for (const j of this.state.jobs) by[j.status] = (by[j.status] || 0) + 1;
    return {
      jobs: this.state.jobs.length, byStatus: by,
      auditEntries: this.state.audit.length,
      allocations: this.state.allocations.filter((a) => a.status === "active").length,
    };
  }
}

// ---------- ShelfLife adapter (thin — swap this file section on Dec 26 brief) ----------
// Food-bank expiry allocation: FEFO (first-expiry-first-out), allergen-safe,
// a lot's quantity is never allocated beyond what it holds, expired lots
// are never allocated. Adapter contract is the swap point: plan/apply/compensate.
export const shelfLifeAdapter = {
  name: "shelflife.allocate",

  plan(state, payload = {}) {
    const today = payload.today || new Date().toISOString().slice(0, 10);
    const lots = state.lots
      .filter((l) => l.expiry >= today && l.qty - (l.allocatedQty || 0) > 0)
      .sort((a, b) => a.expiry.localeCompare(b.expiry) || a.id.localeCompare(b.id));
    const reserved = new Map(lots.map((l) => [l.id, l.allocatedQty || 0]));
    const lines = [];
    const unmet = [];
    for (const req of state.requests.filter((r) => r.status === "open")) {
      let need = req.qty;
      for (const lot of lots) {
        if (need <= 0) break;
        if (lot.item !== req.item) continue;
        const allergens = lot.allergens || [];
        if (allergens.some((a) => (req.avoidAllergens || []).includes(a))) continue; // allergen-safe
        const free = lot.qty - reserved.get(lot.id);
        if (free <= 0) continue;
        const take = Math.min(free, need);
        reserved.set(lot.id, reserved.get(lot.id) + take);
        lines.push({ requestId: req.id, lotId: lot.id, item: lot.item, qty: take, expiry: lot.expiry });
        need -= take;
      }
      if (need > 0) unmet.push({ requestId: req.id, item: req.item, shortBy: need });
    }
    return { today, lines, unmet };
  },

  apply(state, plan, job) {
    // Re-validate at apply time: plan could be stale. No lot allocated twice
    // beyond its quantity, ever — this is the invariant, checked not assumed.
    for (const line of plan.lines) {
      const lot = state.lots.find((l) => l.id === line.lotId);
      if (!lot) { const e = new Error(`lot ${line.lotId} gone`); e.code = "validation"; throw e; }
      if ((lot.allocatedQty || 0) + line.qty > lot.qty) {
        const e = new Error(`lot ${lot.id} would be over-allocated`);
        e.status = 409; throw e; // -> quarantine, human reconciles
      }
      if (lot.expiry < plan.today) { const e = new Error(`lot ${lot.id} expired`); e.code = "validation"; throw e; }
    }
    const created = [];
    for (const line of plan.lines) {
      const lot = state.lots.find((l) => l.id === line.lotId);
      lot.allocatedQty = (lot.allocatedQty || 0) + line.qty;
      const alloc = {
        id: `alloc_${job.id}_${created.length + 1}`,
        jobId: job.id, ...line, status: "active",
      };
      state.allocations.push(alloc);
      created.push(alloc.id);
    }
    for (const req of state.requests) {
      if (req.status !== "open") continue;
      const got = plan.lines.filter((l) => l.requestId === req.id).reduce((s, l) => s + l.qty, 0);
      if (got >= req.qty) req.status = "fulfilled";
      else if (got > 0) req.status = "partially_fulfilled";
    }
    return {
      summary: `${created.length} allocation lines, ${plan.unmet.length} requests short`,
      allocations: created, unmet: plan.unmet,
    };
  },

  compensate(state, plan, job) {
    // Release this job's allocations back to their lots.
    let released = 0;
    for (const alloc of state.allocations) {
      if (alloc.jobId === job.id && alloc.status === "active") {
        const lot = state.lots.find((l) => l.id === alloc.lotId);
        if (lot) lot.allocatedQty = Math.max(0, (lot.allocatedQty || 0) - alloc.qty);
        alloc.status = "released";
        released += 1;
      }
    }
    return { releasedAllocations: released };
  },
};

// Invariant checker — used by UI self-test and Node tests alike.
export function checkInvariants(state, today) {
  const problems = [];
  for (const lot of state.lots) {
    const active = state.allocations
      .filter((a) => a.lotId === lot.id && a.status === "active")
      .reduce((s, a) => s + a.qty, 0);
    if (active > lot.qty) problems.push(`lot ${lot.id} over-allocated ${active}/${lot.qty}`);
    if ((lot.allocatedQty || 0) !== active)
      problems.push(`lot ${lot.id} allocatedQty ${lot.allocatedQty || 0} != active allocations ${active}`);
    if (today && lot.expiry < today && active > 0)
      problems.push(`expired lot ${lot.id} has active allocations`);
  }
  for (const alloc of state.allocations.filter((a) => a.status === "active")) {
    const lot = state.lots.find((l) => l.id === alloc.lotId);
    const req = state.requests.find((r) => r.id === alloc.requestId);
    if (lot && req && (lot.allergens || []).some((a) => (req.avoidAllergens || []).includes(a)))
      problems.push(`allergen violation: lot ${lot.id} -> request ${req.id}`);
  }
  return { ok: problems.length === 0, problems };
}

// Demo seed — clearly sample data, labelled as such in the UI.
export function demoSeed(today = new Date()) {
  const d = (offset) => {
    const t = new Date(today.getTime() + offset * 86400000);
    return t.toISOString().slice(0, 10);
  };
  return {
    lots: [
      { id: "lot_rice_a", item: "rice", qty: 40, allocatedQty: 0, expiry: d(2), allergens: [] },
      { id: "lot_rice_b", item: "rice", qty: 60, allocatedQty: 0, expiry: d(20), allergens: [] },
      { id: "lot_milk_a", item: "milk", qty: 24, allocatedQty: 0, expiry: d(1), allergens: ["milk"] },
      { id: "lot_peanut_a", item: "peanut_butter", qty: 18, allocatedQty: 0, expiry: d(3), allergens: ["peanut"] },
      { id: "lot_bread_old", item: "bread", qty: 30, allocatedQty: 0, expiry: d(-1), allergens: ["gluten"] },
      { id: "lot_bread_a", item: "bread", qty: 25, allocatedQty: 0, expiry: d(2), allergens: ["gluten"] },
      { id: "lot_dal_a", item: "dal", qty: 35, allocatedQty: 0, expiry: d(5), allergens: [] },
    ],
    requests: [
      { id: "req_family_1", household: "Family A (sample)", item: "rice", qty: 50, avoidAllergens: [], status: "open" },
      { id: "req_family_2", household: "Family B (sample)", item: "peanut_butter", qty: 10, avoidAllergens: ["peanut"], status: "open" },
      { id: "req_kitchen", household: "Community kitchen (sample)", item: "bread", qty: 20, avoidAllergens: [], status: "open" },
      { id: "req_family_3", household: "Family C (sample)", item: "milk", qty: 30, avoidAllergens: [], status: "open" },
      { id: "req_family_4", household: "Family D (sample)", item: "dal", qty: 15, avoidAllergens: [], status: "open" },
    ],
  };
}
