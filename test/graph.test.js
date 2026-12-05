import { test } from "node:test";
import assert from "node:assert/strict";
import { handle } from "../src/app.js";
import { responseText, compactPool, RESPONSES_URL } from "../src/core/graph.js";
import { CLASSIFIER_SYSTEM } from "../src/core/serv.js";
import { goingRate, suggestedCaps } from "../src/core/rates.js";

function memStore() {
  const outcomes = [], checks = new Map();
  return { listOutcomes: async () => outcomes, appendOutcome: async (r) => { outcomes.push(r); },
    putCheck: async (id, c) => { checks.set(id, c); }, getCheck: async (id) => checks.get(id) ?? null };
}
const post = (body) => new Request("http://x/api/check", { method: "POST", headers: { "x-demo-session": "demo-session-1" }, body: JSON.stringify(body) });

// A stub SERV: /v1/responses answers as graph 1 would; chat completions as the direct path.
function stub({ graph, calls = [] }) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === RESPONSES_URL) {
      if (graph === "fail") return new Response(JSON.stringify({ error: { message: "Run failed" } }), { status: 502 });
      const input = JSON.parse(body.instructions);
      const out = graph(input);
      return new Response(JSON.stringify({ model: body.model, output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(out) }] }] }),
        { headers: { "x-openserv-request-id": `run-${calls.length}` } });
    }
    const isClassify = body.messages[0].content === CLASSIFIER_SYSTEM;
    const content = isClassify ? JSON.stringify({ task_type: "image-generation", confidence: "high", reason: "stub" }) : JSON.stringify({ sentence: "Fits." });
    return new Response(JSON.stringify({ model: "gpt-6-luna", choices: [{ message: { content }, finish_reason: "stop" }] }));
  };
}
// What graph 1 returns for an image-generation ask. Like the real script step, it computes the
// suggestion from the pool it was sent (records keep task_type so the code's helpers can read them).
const suggestFrom = (input) => suggestedCaps(goingRate((input.pool["image-generation"] ?? []).map((r) => ({ ...r, task_type: "image-generation" })), "image-generation"));
const imageGraph = (cue) => (input) => ({
  valid: true, error: null, task_type: "image-generation", n: 9, cue, suggested: suggestFrom(input),
  going_rate: { per_tx_usd: { p25: 0.4, median: 0.53, p75: 0.56 }, total_usd: { p25: 5.25, median: 5.89, p75: 6.59 }, ttl_hours: { p25: 2, median: 2, p75: 3 } },
  times_usual_total: Math.round((input.ask.total_usd / 5.89) * 10) / 10,
  explanation: "From the graph.", kite_task_summary: `${input.task_summary} | Going rate (image generation, 9 approvals): $5.89 total - ${cue.toUpperCase()}`,
});

test("responseText reads output_text and message parts", () => {
  assert.equal(responseText({ output_text: "a" }), "a");
  assert.equal(responseText({ output: [{ content: [{ text: "b" }, { text: "c" }] }] }), "bc");
});

test("compactPool keeps only typed approve/reject outcomes", () => {
  const p = compactPool([{ task_type: "other", outcome: "approved", per_tx_usd: 1, total_usd: 2, ttl_hours: 3 }, { outcome: "approved" }, { task_type: "other", outcome: "x" }]);
  assert.deepEqual(p, { other: [{ per_tx_usd: 1, total_usd: 2, ttl_hours: 3, outcome: "approved" }] });
});

test("with GRAPH_PRICE_ID, graph 1 runs the card and code cross-checks it", async () => {
  const calls = [];
  const env = { SERV_API_KEY: "k", GRAPH_PRICE_ID: "gr_price", fetchImpl: stub({ graph: imageGraph("high"), calls }) };
  const out = await (await handle(post({ task_summary: "Generate 20 thumbnails", per_tx_usd: 25, total_usd: 100, ttl_hours: 24 }), env, memStore())).json();
  assert.equal(calls.length, 1);                                  // one graph run, no direct calls
  assert.equal(calls[0].body.model, "gr_price");                  // the graph id is the model
  assert.ok(JSON.parse(calls[0].body.instructions).pool["image-generation"].length >= 5); // pool sent in instructions
  assert.equal(out.card.overall, "high");
  assert.equal(out.card.explanation.source, "graph");
  assert.equal(out.card.serv.via, "graph");
  assert.equal(out.card.graph.agrees_with_code, true);
  assert.deepEqual(out.card.graph.run_ids, ["run-1"]);
});

test("disagreement between graph and code is flagged, not hidden", async () => {
  const env = { SERV_API_KEY: "k", GRAPH_PRICE_ID: "gr_price", fetchImpl: stub({ graph: imageGraph("in_line") }) };
  const out = await (await handle(post({ task_summary: "x", per_tx_usd: 25, total_usd: 100, ttl_hours: 24 }), env, memStore())).json();
  assert.equal(out.card.graph.agrees_with_code, false);
  assert.equal(out.card.graph.local_cue, "high");
});

test("at the going rate: graph runs twice (suggestion, then the card on it)", async () => {
  const calls = [];
  const env = { SERV_API_KEY: "k", GRAPH_PRICE_ID: "gr_price", fetchImpl: stub({ graph: imageGraph("in_line"), calls }) };
  const out = await (await handle(post({ task_summary: "Make 15 blog images", at_going_rate: true }), env, memStore())).json();
  assert.equal(calls.length, 2);
  assert.deepEqual(out.ask, suggestFrom(JSON.parse(calls[0].body.instructions)));      // the second run asks at the first run's suggestion
  assert.deepEqual(JSON.parse(calls[1].body.instructions).ask, out.ask);
  assert.equal(out.card.overall, "in_line");
});

test("if the graph fails, the card falls back to the direct SERV calls", async () => {
  const calls = [];
  const env = { SERV_API_KEY: "k", GRAPH_PRICE_ID: "gr_price", fetchImpl: stub({ graph: "fail", calls }) };
  const out = await (await handle(post({ task_summary: "x", per_tx_usd: 25, total_usd: 100, ttl_hours: 24 }), env, memStore())).json();
  assert.equal(out.card.overall, "high");
  assert.equal(out.card.serv.via, undefined);
  assert.ok(calls.some((c) => c.url !== RESPONSES_URL));
});
