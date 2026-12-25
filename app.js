import {
  Ledger, browserStorage, memoryStorage, shelfLifeAdapter,
  checkInvariants, demoSeed, classifyError,
} from "./core.mjs";

const storage = browserStorage();
const ledger = new Ledger(storage);
if (!ledger.state.lots.length) ledger.reset(demoSeed());
if (typeof localStorage === "undefined" || storage !== localStorage) {
  document.getElementById("storageNote").textContent =
    "localStorage unavailable in this browser — running on in-memory storage, data will not persist. Sample lots/requests. No server, no network calls.";
}
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const today = () => new Date().toISOString().slice(0, 10);
let counter = ledger.state.jobs.length;

function log(msg) {
  $("log").textContent = msg;
}

function statusChip(s) {
  const cls = s === "succeeded" ? "ok"
    : ["awaiting_approval", "retry_scheduled", "quarantined", "partially_fulfilled"].includes(s) ? "warn"
    : ["failed_terminal", "rejected"].includes(s) ? "bad" : "";
  return `<span class="chip ${cls}">${esc(s)}</span>`;
}

function render() {
  const st = ledger.stats();
  const inv = checkInvariants(ledger.state, today());
  $("stats").innerHTML = [
    [st.jobs, "jobs in ledger"],
    [st.byStatus.awaiting_approval || 0, "awaiting approval"],
    [st.allocations, "active allocations"],
    [st.auditEntries, "audit entries"],
    [inv.ok ? "✓ hold" : "✗ BROKEN", "invariants (no double-alloc / allergen / expired)"],
  ].map(([v, l]) => `<div class="card"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join("");

  $("jobs").innerHTML = ledger.state.jobs.length ? `<table>
    <tr><th>Job</th><th>Idempotency key</th><th>Status</th><th>Attempts</th><th>Result</th><th>Actions</th></tr>
    ${ledger.state.jobs.map((j) => `<tr>
      <td class="mono">${esc(j.id)}<br>${esc(j.type)}</td>
      <td class="mono">${esc(j.idempotencyKey)}</td>
      <td>${statusChip(j.status)}</td>
      <td>${j.attempts}/${j.maxAttempts}${j.nextRetryMs && j.status === "retry_scheduled" ? `<br><span class="mono">backoff ${j.nextRetryMs}ms</span>` : ""}</td>
      <td>${esc(j.result?.summary || "")}</td>
      <td>${j.status === "awaiting_approval"
        ? `<button class="small" data-act="approve" data-id="${j.id}">Approve</button>
           <button class="small ghost" data-act="reject" data-id="${j.id}">Reject</button>`
        : ["queued", "retry_scheduled"].includes(j.status)
          ? `<button class="small" data-act="run" data-id="${j.id}">Run</button>`
          : j.status === "succeeded"
            ? `<button class="small ghost" data-act="rollback" data-id="${j.id}">Rollback</button>` : ""}
      </td></tr>`).join("")}</table>`
    : `<p class="empty">No jobs yet — enqueue one above.</p>`;

  $("lots").innerHTML = `<table><tr><th>Lot</th><th>Item</th><th>Qty</th><th>Allocated</th><th>Expiry</th><th>Allergens</th></tr>
    ${ledger.state.lots.map((l) => `<tr><td class="mono">${esc(l.id)}</td><td>${esc(l.item)}</td>
      <td>${l.qty}</td><td>${l.allocatedQty || 0}</td>
      <td>${esc(l.expiry)}${l.expiry < today() ? ' <span class="chip bad">expired</span>' : ""}</td>
      <td>${esc((l.allergens || []).join(", ") || "—")}</td></tr>`).join("")}</table>`;

  $("requests").innerHTML = `<table><tr><th>Household</th><th>Needs</th><th>Avoids</th><th>Status</th></tr>
    ${ledger.state.requests.map((r) => `<tr><td>${esc(r.household)}</td>
      <td>${r.qty} × ${esc(r.item)}</td><td>${esc((r.avoidAllergens || []).join(", ") || "—")}</td>
      <td>${statusChip(r.status)}</td></tr>`).join("")}</table>`;

  $("allocations").innerHTML = ledger.state.allocations.length
    ? `<table><tr><th>Allocation</th><th>Request</th><th>Lot</th><th>Qty</th><th>Status</th></tr>
      ${ledger.state.allocations.map((a) => `<tr><td class="mono">${esc(a.id)}</td>
        <td class="mono">${esc(a.requestId)}</td><td class="mono">${esc(a.lotId)}</td>
        <td>${a.qty} × ${esc(a.item)}</td><td>${statusChip(a.status)}</td></tr>`).join("")}</table>`
    : `<p class="empty">No allocations yet.</p>`;

  const v = ledger.verifyAudit();
  $("auditStatus").textContent = v.ok
    ? `Chain verified: ${v.entries} entries, every link intact.`
    : `CHAIN BROKEN at entry ${v.at}: ${v.why}`;
  $("audit").innerHTML = `<table><tr><th>#</th><th>Time</th><th>Event</th><th>Detail</th><th>Hash</th></tr>
    ${[...ledger.state.audit].reverse().slice(0, 30).map((e) => `<tr><td>${e.seq}</td>
      <td class="mono">${esc(e.ts.slice(11, 19))}</td><td>${esc(e.type)}</td>
      <td class="mono">${esc(JSON.stringify(e.detail))}</td>
      <td class="mono">${esc(e.hash)}</td></tr>`).join("")}</table>`;
}

function enqueueAlloc(key) {
  return ledger.enqueue({
    type: "shelflife.allocate",
    payload: { today: today() },
    idempotencyKey: key,
    sideEffect: true,
  });
}

$("btnEnqueue").onclick = () => {
  counter += 1;
  const { job } = enqueueAlloc(`alloc-${Date.now().toString(36)}-${counter}`);
  log(`Enqueued ${job.id} → status ${job.status}. It will NOT run until you approve it in the ledger.`);
  render();
};

$("btnDup").onclick = () => {
  const key = `webhook-${Date.now().toString(36)}`;
  const first = enqueueAlloc(key);
  const second = enqueueAlloc(key); // same webhook delivered twice
  log(`Webhook delivered twice with key "${key}".\n` +
    `1st → job ${first.job.id} (duplicate: ${first.duplicate})\n` +
    `2nd → job ${second.job.id} (duplicate: ${second.duplicate}) — suppressed, audited.\n` +
    `Approve + run it: exactly one allocation set is created.`);
  render();
};

$("btnCrash").onclick = () => {
  counter += 1;
  const { job } = enqueueAlloc(`crash-${Date.now().toString(36)}-${counter}`);
  ledger.approve(job.id, "demo");
  const crashAdapter = {
    name: "crash.demo",
    plan: (s, p) => shelfLifeAdapter.plan(s, p),
    apply: (s, plan, j) => {
      shelfLifeAdapter.apply(s, plan, j);
      const e = new Error("process died after apply"); e.status = 503; throw e;
    },
    compensate: shelfLifeAdapter.compensate,
  };
  const before = ledger.state.allocations.filter((a) => a.status === "active").length;
  const r = ledger.run(job.id, crashAdapter);
  const after = ledger.state.allocations.filter((a) => a.status === "active").length;
  log(`Crash demo: allocations applied, then process "died" (503).\n` +
    `Classifier: ${r.classification.verdict} — ${r.classification.reason}.\n` +
    `Active allocations before ${before} → after crash ${after} (snapshot rollback, zero partial state).\n` +
    `Job status: ${ledger.getJob(job.id).status}, backoff ${ledger.getJob(job.id).nextRetryMs}ms. Hit Run in the ledger to retry cleanly.`);
  render();
};

$("btnReset").onclick = () => {
  ledger.reset(demoSeed());
  log("Sample data reset. Audit trail restarted with ledger.reset entry.");
  render();
};

$("btnSelfTest").onclick = () => {
  const results = [];
  const check = (name, cond) => results.push(`${cond ? "✓" : "✗ FAIL"} ${name}`);
  // isolated ledger so self-test never touches the visible data
  const t = new Ledger(memoryStorage());
  t.reset(demoSeed());
  const a = t.enqueue({ type: "shelflife.allocate", payload: { today: today() }, idempotencyKey: "self-1" });
  const b = t.enqueue({ type: "shelflife.allocate", payload: { today: today() }, idempotencyKey: "self-1" });
  check("duplicate key → one job", b.duplicate && t.state.jobs.length === 1);
  check("approval gate blocks run", t.run(a.job.id, shelfLifeAdapter).blocked === "approval_gate");
  t.approve(a.job.id);
  check("approved job runs", t.run(a.job.id, shelfLifeAdapter).ok === true);
  check("invariants hold (no double-alloc/allergen/expired)", checkInvariants(t.state, today()).ok);
  check("allergen request got nothing unsafe",
    !t.state.allocations.some((x) => x.requestId === "req_family_2"));
  check("expired lot untouched", t.state.lots.find((l) => l.id === "lot_bread_old").allocatedQty === 0);
  check("rollback releases everything",
    t.rollback(a.job.id, shelfLifeAdapter).ok &&
    t.state.lots.every((l) => (l.allocatedQty || 0) === 0));
  check("audit chain verifies", t.verifyAudit().ok);
  check("classifier: 503 retryable / 400 terminal / unknown quarantine",
    classifyError({ status: 503 }).verdict === "retryable" &&
    classifyError({ status: 400 }).verdict === "terminal" &&
    classifyError({}).verdict === "quarantine");
  log("In-app self-test (isolated ledger, visible data untouched):\n" + results.join("\n") +
    `\n${results.filter((r) => r.startsWith("✓")).length}/${results.length} passed. Node suite: node tests/test_queuemender.mjs`);
};

document.addEventListener("click", (ev) => {
  const btn = ev.target.closest("button[data-act]");
  if (!btn) return;
  const { act, id } = btn.dataset;
  if (act === "approve") { ledger.approve(id); log(`Approved ${id}. Now Run it.`); }
  if (act === "reject") { ledger.reject(id, "human", "rejected in UI"); log(`Rejected ${id} — it will never run.`); }
  if (act === "run") {
    const r = ledger.run(id, shelfLifeAdapter);
    log(r.ok ? `Ran ${id}: ${r.result.summary}. Unmet: ${JSON.stringify(r.result.unmet)}`
             : `Run blocked/failed: ${r.why || r.error || ""}`);
  }
  if (act === "rollback") {
    const r = ledger.rollback(id, shelfLifeAdapter);
    log(r.ok ? `Rolled back ${id}: released ${r.compensation?.releasedAllocations ?? 0} allocations, lots + requests restored.`
             : `Rollback refused: ${r.why}`);
  }
  render();
});

render();
