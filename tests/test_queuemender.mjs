// Node tests: node tests/test_queuemender.mjs  (exit 1 on any failure)
import assert from "node:assert/strict";
import {
  Ledger, memoryStorage, classifyError, backoffMs,
  shelfLifeAdapter, checkInvariants, demoSeed, LEDGER_KEY,
} from "../core.mjs";

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log(`ok   ${name}`); }
  catch (e) { fail++; console.log(`FAIL ${name}: ${e.message}`); }
}
const TODAY = "2026-12-26";
function fresh() {
  const storage = memoryStorage();
  const ledger = new Ledger(storage, () => Date.parse("2026-12-26T11:00:00Z"));
  // seed relative to fixed date for determinism
  ledger.reset(demoSeed(new Date("2026-12-26T00:00:00Z")));
  return { ledger, storage };
}
function approvedAllocJob(ledger, key = "alloc-1") {
  const { job } = ledger.enqueue({
    type: "shelflife.allocate", payload: { today: TODAY },
    idempotencyKey: key, sideEffect: true,
  });
  ledger.approve(job.id);
  return job;
}

t("retry classifier: retryable vs terminal vs quarantine", () => {
  assert.equal(classifyError({ status: 503 }).verdict, "retryable");
  assert.equal(classifyError({ status: 429 }).verdict, "retryable");
  assert.equal(classifyError({ code: "timeout" }).verdict, "retryable");
  assert.equal(classifyError({ status: 400 }).verdict, "terminal");
  assert.equal(classifyError({ status: 401 }).verdict, "terminal");
  assert.equal(classifyError({ status: 404 }).verdict, "terminal");
  assert.equal(classifyError({ status: 409 }).verdict, "quarantine");
  assert.equal(classifyError({}).verdict, "quarantine"); // unknown never blind-retries
  assert.equal(backoffMs(1), 1000);
  assert.equal(backoffMs(2), 2000);
  assert.equal(backoffMs(99), 60000);
});

t("idempotency: duplicate webhook creates exactly one job", () => {
  const { ledger } = fresh();
  const a = ledger.enqueue({ type: "shelflife.allocate", payload: { today: TODAY }, idempotencyKey: "wh_123" });
  const b = ledger.enqueue({ type: "shelflife.allocate", payload: { today: TODAY }, idempotencyKey: "wh_123" });
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(a.job.id, b.job.id);
  assert.equal(ledger.state.jobs.length, 1);
  assert.ok(ledger.state.audit.some((e) => e.type === "job.duplicate_suppressed"));
});

t("enqueue without idempotency key is refused", () => {
  const { ledger } = fresh();
  assert.throws(() => ledger.enqueue({ type: "x" }), /idempotencyKey/);
});

t("approval gate: side-effect job cannot run unapproved", () => {
  const { ledger } = fresh();
  const { job } = ledger.enqueue({ type: "shelflife.allocate", payload: { today: TODAY }, idempotencyKey: "g1" });
  const blocked = ledger.run(job.id, shelfLifeAdapter);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, "approval_gate");
  assert.equal(ledger.state.allocations.length, 0);
  ledger.approve(job.id);
  assert.equal(ledger.run(job.id, shelfLifeAdapter).ok, true);
});

t("rejected job never runs", () => {
  const { ledger } = fresh();
  const { job } = ledger.enqueue({ type: "shelflife.allocate", payload: { today: TODAY }, idempotencyKey: "g2" });
  ledger.reject(job.id, "human", "wrong day");
  assert.equal(ledger.run(job.id, shelfLifeAdapter).ok, false);
  assert.equal(ledger.state.allocations.length, 0);
});

t("ShelfLife: FEFO, allergen-safe, expired skipped, partial flagged", () => {
  const { ledger } = fresh();
  const job = approvedAllocJob(ledger);
  const r = ledger.run(job.id, shelfLifeAdapter);
  assert.equal(r.ok, true);
  const s = ledger.state;
  // FEFO: rice 50 = 40 from lot_rice_a (expiry +2d) + 10 from lot_rice_b (+20d)
  const rice = s.allocations.filter((a) => a.item === "rice");
  assert.deepEqual(rice.map((a) => [a.lotId, a.qty]), [["lot_rice_a", 40], ["lot_rice_b", 10]]);
  // allergen: Family B avoids peanut -> zero peanut_butter allocated to them
  assert.equal(s.allocations.filter((a) => a.requestId === "req_family_2").length, 0);
  assert.ok(r.result.unmet.some((u) => u.requestId === "req_family_2" && u.shortBy === 10));
  // expired bread lot never touched; fresh bread used
  assert.equal(s.lots.find((l) => l.id === "lot_bread_old").allocatedQty, 0);
  assert.equal(s.lots.find((l) => l.id === "lot_bread_a").allocatedQty, 20);
  // milk 30 requested, 24 exist -> partial, short 6
  assert.ok(r.result.unmet.some((u) => u.requestId === "req_family_3" && u.shortBy === 6));
  assert.equal(s.requests.find((x) => x.id === "req_family_3").status, "partially_fulfilled");
  assert.equal(checkInvariants(s, TODAY).ok, true);
});

t("no lot allocated twice: second run allocates nothing new", () => {
  const { ledger } = fresh();
  ledger.run(approvedAllocJob(ledger, "a1").id, shelfLifeAdapter);
  const before = JSON.stringify(ledger.state.allocations);
  const job2 = approvedAllocJob(ledger, "a2");
  const r2 = ledger.run(job2.id, shelfLifeAdapter);
  assert.equal(r2.ok, true);
  assert.equal(r2.result.allocations.length, 0); // fulfilled/partial requests not re-served
  assert.equal(JSON.stringify(ledger.state.allocations), before);
  assert.equal(checkInvariants(ledger.state, TODAY).ok, true);
});

t("duplicate webhook end-to-end: one allocation set only", () => {
  const { ledger } = fresh();
  const first = ledger.enqueue({ type: "shelflife.allocate", payload: { today: TODAY }, idempotencyKey: "wh_dup" });
  ledger.enqueue({ type: "shelflife.allocate", payload: { today: TODAY }, idempotencyKey: "wh_dup" });
  ledger.approve(first.job.id);
  ledger.run(first.job.id, shelfLifeAdapter);
  assert.equal(ledger.state.jobs.length, 1);
  assert.equal(checkInvariants(ledger.state, TODAY).ok, true);
});

t("crash mid-apply: snapshot restored, retryable, no partial allocation", () => {
  const { ledger } = fresh();
  const crashAdapter = {
    name: "crash.demo",
    plan: (s, p) => shelfLifeAdapter.plan(s, p),
    apply: (s, plan, job) => {
      shelfLifeAdapter.apply(s, plan, job); // side effects happen...
      const e = new Error("process died after apply"); e.status = 503; throw e; // ...then crash
    },
    compensate: shelfLifeAdapter.compensate,
  };
  const job = approvedAllocJob(ledger, "crash1");
  const r = ledger.run(job.id, crashAdapter);
  assert.equal(r.ok, false);
  assert.equal(r.classification.verdict, "retryable");
  assert.equal(ledger.getJob(job.id).status, "retry_scheduled");
  assert.equal(ledger.state.allocations.length, 0); // rolled back by snapshot
  assert.ok(ledger.state.lots.every((l) => (l.allocatedQty || 0) === 0));
  // retry with healthy adapter succeeds cleanly
  assert.equal(ledger.run(job.id, shelfLifeAdapter).ok, true);
  assert.equal(checkInvariants(ledger.state, TODAY).ok, true);
});

t("rollback of succeeded job releases lots and restores requests", () => {
  const { ledger } = fresh();
  const job = approvedAllocJob(ledger, "rb1");
  ledger.run(job.id, shelfLifeAdapter);
  assert.ok(ledger.state.allocations.length > 0);
  const r = ledger.rollback(job.id, shelfLifeAdapter);
  assert.equal(r.ok, true);
  assert.ok(r.compensation.releasedAllocations > 0);
  assert.equal(ledger.getJob(job.id).status, "rolled_back");
  assert.ok(ledger.state.lots.every((l) => (l.allocatedQty || 0) === 0));
  assert.ok(ledger.state.requests.every((x) => x.status === "open"));
  assert.equal(ledger.state.allocations.filter((a) => a.status === "active").length, 0);
  // second rollback refused
  assert.equal(ledger.rollback(job.id, shelfLifeAdapter).ok, false);
});

t("audit is append-only and hash-chained; tamper detected", () => {
  const { ledger } = fresh();
  ledger.run(approvedAllocJob(ledger, "au1").id, shelfLifeAdapter);
  assert.equal(ledger.verifyAudit().ok, true);
  const types = ledger.state.audit.map((e) => e.type);
  for (const want of ["ledger.reset", "job.enqueued", "job.approved", "job.succeeded"])
    assert.ok(types.includes(want), `missing ${want}`);
  // simulate tampering in stored state
  ledger.state.audit[1] = { ...ledger.state.audit[1], detail: { forged: true } };
  assert.equal(ledger.verifyAudit().ok, false);
});

t("durability: ledger reloads from storage with jobs + audit intact", () => {
  const { ledger, storage } = fresh();
  const job = approvedAllocJob(ledger, "dur1");
  ledger.run(job.id, shelfLifeAdapter);
  assert.ok(storage.getItem(LEDGER_KEY).length > 100);
  const reloaded = new Ledger(storage);
  assert.equal(reloaded.state.jobs.length, 1);
  assert.equal(reloaded.state.jobs[0].status, "succeeded");
  assert.equal(reloaded.verifyAudit().ok, true);
  assert.equal(checkInvariants(reloaded.state, TODAY).ok, true);
  // idempotency survives reload too
  const dup = reloaded.enqueue({ type: "shelflife.allocate", payload: {}, idempotencyKey: "dur1" });
  assert.equal(dup.duplicate, true);
});

t("terminal failure does not retry; quarantine holds unknown failures", () => {
  const { ledger } = fresh();
  const bad = { name: "bad", plan: () => ({}), apply: () => { const e = new Error("bad input"); e.status = 400; throw e; } };
  const j1 = approvedAllocJob(ledger, "t1");
  ledger.run(j1.id, bad);
  assert.equal(ledger.getJob(j1.id).status, "failed_terminal");
  const weird = { name: "weird", plan: () => ({}), apply: () => { throw new Error("???"); } };
  const j2 = approvedAllocJob(ledger, "t2");
  ledger.run(j2.id, weird);
  assert.equal(ledger.getJob(j2.id).status, "quarantined");
});

t("over-allocation plan is quarantined, state untouched", () => {
  const { ledger } = fresh();
  const greedy = {
    name: "greedy",
    plan: () => ({ today: TODAY, lines: [{ requestId: "req_family_1", lotId: "lot_rice_a", item: "rice", qty: 999, expiry: TODAY }], unmet: [] }),
    apply: (s, p, j) => shelfLifeAdapter.apply(s, p, j),
  };
  const job = approvedAllocJob(ledger, "ov1");
  const r = ledger.run(job.id, greedy);
  assert.equal(r.ok, false);
  assert.equal(ledger.getJob(job.id).status, "quarantined"); // 409 conflict
  assert.equal(ledger.state.allocations.length, 0);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
