import { test } from "node:test";
import assert from "node:assert/strict";
import { learnedPrices, withFloor, applyLearned } from "../src/core/learned.js";
import { handle } from "../src/app.js";

const row = (task_type, charged_usd, settle, extra = {}) => ({ task_type, charged_usd, tx_url: `https://basescan.org/tx/${task_type}`, settle, ...extra });
const paidLearn = { outcome: "paid", learn: true, note: "n", run_id: "run-1", graph_id: "gr_x" };

test("learnedPrices: only paid rows graph 2 chose to learn from, highest charge wins", () => {
  const l = learnedPrices([
    row("video-generation", 1.33, paidLearn, { listed_usd: 0.98 }),
    row("video-generation", 0.9, paidLearn),
    row("video-generation", 5, { outcome: "paid", learn: false }),          // graph 2 said don't learn
    row("video-generation", 7, { outcome: "payment_outcome_pending", learn: true }),
    row("image-generation", 0, paidLearn),                                   // free call
    row("data-api-lookup", 0.01, null),                                      // never settled
  ]);
  assert.deepEqual(Object.keys(l), ["video-generation"]);
  assert.equal(l["video-generation"].floor_usd, 1.33);
  assert.equal(l["video-generation"].n, 2);
  assert.equal(l["video-generation"].top.listed_usd, 0.98);
  assert.equal(l["video-generation"].top.run_id, "run-1");
});

test("withFloor: raises the per-payment cap (and total if needed) to cover a learned charge", () => {
  assert.deepEqual(withFloor({ per_tx_usd: 1, total_usd: 0.5, ttl_hours: 2 }, { floor_usd: 1.331 }),
    { per_tx_usd: 1.34, total_usd: 1.34, ttl_hours: 2, raised_by_learned_price: true });
  const s = { per_tx_usd: 3.2, total_usd: 23.97, ttl_hours: 6 };
  assert.equal(withFloor(s, { floor_usd: 1.33 }), s);
  assert.equal(withFloor(null, { floor_usd: 1.33 }), null);
  assert.equal(withFloor(s, undefined), s);
});

test("applyLearned: an in-line ask below a real Kite charge is cued low, with the reason first", () => {
  const card = { task_type: "video-generation", label: "Video generation", ask: { per_tx_usd: 1, total_usd: 10, ttl_hours: 6 },
    dims: { per_tx_usd: { cue: "in_line" } }, overall: "in_line", notes: ["In line.", "The per-payment cap is below what a single call of this type usually costs."], suggestion: { per_tx_usd: 0.9, total_usd: 9, ttl_hours: 6 } };
  applyLearned(card, { floor_usd: 1.33, n: 1, top: { tx_url: "https://basescan.org/tx/0x1" } });
  assert.equal(card.overall, "low");
  assert.equal(card.dims.per_tx_usd.cue, "low");
  assert.deepEqual(card.learned.changed_cue, { from: "in_line", to: "low" });
  assert.match(card.notes[0], /Kite charged \$1\.33 for one video generation call/);
  assert.equal(card.suggestion.per_tx_usd, 1.33);
  assert.equal(card.notes.filter((n) => /usually costs/.test(n)).length, 0);
});

test("applyLearned: a high ask stays high; an ask that covers the charge is left alone", () => {
  const high = { ask: { per_tx_usd: 1 }, dims: { per_tx_usd: { cue: "in_line" } }, overall: "high", notes: [], suggestion: null };
  applyLearned(high, { floor_usd: 1.33, n: 1, top: {} });
  assert.equal(high.overall, "high");
  const ok = { ask: { per_tx_usd: 3 }, dims: { per_tx_usd: { cue: "in_line" } }, overall: "in_line", notes: ["In line."], suggestion: null };
  applyLearned(ok, { floor_usd: 1.33, n: 1, top: {} });
  assert.equal(ok.overall, "in_line");
  assert.equal(ok.learned.ask_below_floor, false);
  assert.deepEqual(ok.notes, ["In line."]);
});

// End to end through the API with the committed ledger: graph 2 learned a real $1.33 video charge.
function memStore() {
  const checks = new Map();
  return { listOutcomes: async () => [], appendOutcome: async () => {}, putCheck: async (id, c) => { checks.set(id, c); }, getCheck: async (id) => checks.get(id) ?? null };
}
const stubServ = (taskType) => async () => new Response(JSON.stringify({ model: "gpt-6-luna",
  choices: [{ message: { content: JSON.stringify({ task_type: taskType, confidence: "high", reason: "stub" }) }, finish_reason: "stop" }] }), { headers: { "x-openserv-request-id": "req-1" } });
const post = (path, body) => new Request(`http://x${path}`, { method: "POST", headers: { "x-demo-session": "demo-session-1" }, body: JSON.stringify(body) });

test("api: a $1 video cap carries graph 2's real $1.33 charge as evidence", async () => {
  const out = await (await handle(post("/api/check", { task_summary: "Generate a 5-second product video", per_tx_usd: 1, total_usd: 5, ttl_hours: 1 }),
    { SERV_API_KEY: "k", fetchImpl: stubServ("video-generation") }, memStore())).json();
  assert.equal(out.card.overall, "low");
  assert.equal(out.card.learned.floor_usd, 1.33);
  assert.equal(out.card.learned.ask_below_floor, true);
  assert.match(out.card.learned.evidence.tx_url, /^https:\/\/basescan\.org\/tx\/0x69291749/);
  assert.match(out.card.notes[0], /Kite charged \$1\.33/);
  assert.ok(out.card.suggestion.per_tx_usd >= 1.33);
});

test("api: config lists the learned prices behind the cards", async () => {
  const cfg = await (await handle(new Request("http://x/api/config"), {}, memStore())).json();
  assert.equal(cfg.learned_prices["video-generation"].floor_usd, 1.33);
  assert.ok(!("image-generation" in cfg.learned_prices) || cfg.learned_prices["image-generation"].floor_usd > 0);
});
