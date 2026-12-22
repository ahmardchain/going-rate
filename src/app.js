// Platform-neutral request handler, shared by the Cloudflare Worker and the
// local Node dev server. `store` abstracts where outcomes live (KV or a file).
import seed from "../data/seed-pool.json" with { type: "json" };
// Real, Kite-verified session decisions (exported by `going-rate ledger` from
// kpass session status / kpass user sessions). Committed, so every deploy has them.
import verified from "../data/verified-pool.json" with { type: "json" };
import { classify, explain, explanationFacts, SERV_MODEL } from "./core/serv.js";
import { buildCard, goingRate, suggestedCaps, kiteTaskSummary } from "./core/rates.js";
import { TASK_TYPES, labelFor } from "./core/taxonomy.js";
import { runGraph, compactPool } from "./core/graph.js";
// Real Kite payments, each settled by graph 2. Its learn decisions set a price floor per task type.
import ledger from "../public/ledger.json" with { type: "json" };
import { learnedPrices, applyLearned, withFloor } from "./core/learned.js";

const LEARNED = learnedPrices(ledger.rows);
const suggestFor = (records, taskType) => withFloor(suggestedCaps(goingRate(records, taskType)), LEARNED[taskType]);

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

const num = (v, name, max) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > max) throw new RangeError(`${name} must be a number between 0 and ${max}`);
  return Math.round(n * 100) / 100;
};

// Demo outcomes are scoped to one browser so public visitors don't skew each
// other's rate card. Outcomes confirmed through `kpass session status` are global.
const scopeFor = (sid) => (sid && /^[a-z0-9-]{8,64}$/i.test(sid) ? `demo:${sid}` : null);

async function pool(store, sid) {
  const scope = scopeFor(sid);
  const known = new Set(verified.records.map((r) => r.kite_request_id).filter(Boolean));
  const outcomes = (await store.listOutcomes())
    .filter((r) => r.scope === "global" || (scope && r.scope === scope))
    .filter((r) => !r.kite_request_id || !known.has(r.kite_request_id));
  return [...seed.records, ...verified.records, ...outcomes];
}

function provenance(records, taskType) {
  const approved = records.filter((r) => r.task_type === taskType && r.outcome === "approved");
  return {
    seeded: approved.filter((r) => r.seeded).length,
    demo_clicks: approved.filter((r) => r.scope?.startsWith("demo:")).length,
    kite_verified: approved.filter((r) => r.kite_verified).length,
  };
}

async function classifyOrFail(body, env) {
  const task_summary = String(body.task_summary ?? "").trim().slice(0, 500);
  if (!task_summary) throw new RangeError("task_summary is required");
  if (!env.SERV_API_KEY && !env.fetchImpl) {
    throw new Error("SERV_API_KEY is not set on this deployment. Add it as a secret (Worker > Settings > Variables and Secrets).");
  }
  const payment_context = body.payment_context ? String(body.payment_context).slice(0, 200) : null;
  const classification = await classify({ taskSummary: task_summary, paymentContext: payment_context }, { apiKey: env.SERV_API_KEY, fetchImpl: env.fetchImpl });
  return { task_summary, payment_context, classification };
}

export async function handle(request, env, store) {
  const url = new URL(request.url);
  const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
  const sid = request.headers.get("x-demo-session") || body.demo_session;

  try {
    if (url.pathname === "/api/config") {
      return json({ model: SERV_MODEL, task_types: TASK_TYPES, seed_note: seed.note, seed_records: seed.records.length, verified_records: verified.records.length, verified_updated_at: verified.updated_at, graphs: { price: env.GRAPH_PRICE_ID ?? null, settle: env.GRAPH_SETTLE_ID ?? null },
        learned_prices: Object.fromEntries(Object.entries(LEARNED).map(([t, l]) => [t, { floor_usd: l.floor_usd, n: l.n, tx_url: l.top?.tx_url ?? null }])) });
    }

    // Kite-verified session decisions (real approvals and rejections), for the ledger page.
    if (url.pathname === "/api/verified") {
      return json(verified);
    }

    // The rate card for every task type.
    if (url.pathname === "/api/rates") {
      const records = await pool(store, sid);
      return json(TASK_TYPES.map((t) => {
        const r = goingRate(records, t.id);
        const real = records.filter((x) => x.task_type === t.id && x.kite_verified).map((x) => x.at).sort();
        return { task_type: t.id, label: t.label, n: r.n, enough: r.enough, provenance: provenance(records, t.id), last_verified_at: real.at(-1) ?? null,
          median: { per_tx_usd: r.per_tx_usd.median, total_usd: r.total_usd.median, ttl_hours: r.ttl_hours.median },
          suggestion: suggestFor(records, t.id), learned_floor_usd: LEARNED[t.id]?.floor_usd ?? null };
      }));
    }

    // Before asking: classify the task and return caps that land in line.
    if (url.pathname === "/api/suggest" && request.method === "POST") {
      const { task_summary, classification } = await classifyOrFail(body, env);
      if (!classification.ok) return json({ task_summary, classification, suggestion: null });
      const records = await pool(store, sid);
      return json({ task_summary, classification, label: labelFor(classification.task_type), suggestion: suggestFor(records, classification.task_type) });
    }

    // The approval card: requested caps vs the going rate for this task type.
    if (url.pathname === "/api/check" && request.method === "POST") {
      // With at_going_rate: true, the ask is the suggestion for the same classification,
      // so one SERV classification drives both the suggested caps and the card.
      const atRate = body.at_going_rate === true;
      const ask = atRate ? null : {
        per_tx_usd: num(body.per_tx_usd, "per_tx_usd", 10_000),
        total_usd: num(body.total_usd, "total_usd", 100_000),
        ttl_hours: num(body.ttl_hours, "ttl_hours", 24 * 30),
      };
      if (ask && ask.per_tx_usd > ask.total_usd) throw new RangeError("per_tx_usd can't exceed total_usd");

      // Graph Sharding path: graph 1 ("Price the ask") runs the card end to end.
      if (env.GRAPH_PRICE_ID) {
        const viaGraph = await graphCheck(body, ask, atRate);
        if (viaGraph) return viaGraph;
      }

      const { task_summary, payment_context, classification } = await classifyOrFail(body, env);
      if (atRate && classification.ok) {
        const sug = suggestFor(await pool(store, sid), classification.task_type);
        if (!sug) return json({ task_summary, classification, card: null, error: "no going rate for this task type yet" });
        return handleCard({ task_summary, payment_context, classification, ask: sug });
      }
      if (atRate) return json({ task_summary, classification, card: null });
      return handleCard({ task_summary, payment_context, classification, ask });
    }

    // Runs graph 1 for one ask (or, at the going rate, once for the suggestion and once on it).
    // Returns a Response, or null to fall back to the direct-call path if the graph fails.
    async function graphCheck(reqBody, ask, atRate) {
      const task_summary = String(reqBody.task_summary ?? "").trim().slice(0, 500);
      if (!task_summary) throw new RangeError("task_summary is required");
      const payment_context = reqBody.payment_context ? String(reqBody.payment_context).slice(0, 200) : null;
      const records = await pool(store, sid);
      const compact = compactPool(records);
      const opts = { apiKey: env.SERV_API_KEY, fetchImpl: env.fetchImpl };
      const runs = [];
      let theAsk = ask;
      if (atRate) {
        // Any valid ask works for the first run; we only read its task type and suggestion.
        const probe = await runGraph(env.GRAPH_PRICE_ID, { task_summary, payment_context, ask: { per_tx_usd: 1, total_usd: 1, ttl_hours: 1 }, pool: compact }, opts);
        runs.push(probe.runId);
        if (!probe.ok || !probe.data?.suggested) return null;
        // Graph 1's suggestion, raised if graph 2 learned a higher real charge for this type.
        theAsk = TASK_TYPES.some((t) => t.id === probe.data.task_type) ? withFloor(probe.data.suggested, LEARNED[probe.data.task_type]) : probe.data.suggested;
      }
      const run = await runGraph(env.GRAPH_PRICE_ID, { task_summary, payment_context, ask: theAsk, pool: compact }, opts);
      runs.push(run.runId);
      if (!run.ok || !run.data?.valid || !TASK_TYPES.some((t) => t.id === run.data.task_type)) return null;
      const g = run.data;

      // Cross-check: the same card computed by Going Rate's own code from the graph's task type.
      const card = buildCard(records, g.task_type, theAsk);
      const localCue = card.overall;
      card.label = labelFor(g.task_type);
      card.provenance = provenance(records, g.task_type);
      card.overall = g.cue ?? card.overall;
      card.explanation = g.explanation ? { text: g.explanation, source: "graph", requestId: run.runId } : undefined;
      const localSummary = kiteTaskSummary(task_summary, { ...card, overall: localCue });
      card.kite_task_summary = typeof g.kite_task_summary === "string" && g.kite_task_summary.length <= 240 ? g.kite_task_summary : localSummary;
      const near = (a, b) => a == null || b == null ? a == b : Math.abs(a - b) < 0.011;
      card.graph = {
        id: env.GRAPH_PRICE_ID, run_ids: runs, ms: run.ms,
        agrees_with_code: g.cue === localCue && near(g.suggested?.total_usd, card.suggestion?.total_usd) && near(g.suggested?.per_tx_usd, card.suggestion?.per_tx_usd),
        local_cue: localCue,
      };
      // Graph 2's learned price, applied after the cross-check so agreement compares graph 1 with code like for like.
      applyLearned(card, LEARNED[g.task_type]);
      if (card.learned?.changed_cue) card.kite_task_summary = kiteTaskSummary(task_summary, card);
      card.serv = { model: SERV_MODEL, via: "graph", graph_id: env.GRAPH_PRICE_ID, classify_request_id: run.runId, explain_request_id: run.runId };
      const classification = { ok: true, task_type: g.task_type, confidence: "graph", reason: "Graph 1: decision step", requestId: run.runId };
      const check_id = crypto.randomUUID();
      const check = { check_id, task_summary, payment_context, ask: theAsk, classification, at: new Date().toISOString() };
      await store.putCheck(check_id, check);
      return json({ ...check, card });
    }

    async function handleCard({ task_summary, payment_context, classification, ask }) {
      const check_id = crypto.randomUUID();
      const check = { check_id, task_summary, payment_context, ask, classification, at: new Date().toISOString() };
      if (!classification.ok) {
        await store.putCheck(check_id, check);
        return json({ ...check, card: null });
      }
      const records = await pool(store, sid);
      const card = buildCard(records, classification.task_type, ask);
      card.label = labelFor(classification.task_type);
      card.provenance = provenance(records, classification.task_type);
      applyLearned(card, LEARNED[classification.task_type]);
      // SERV call #2: one sentence explaining the card. Numbers come from code.
      if (card.rate.enough) {
        const d = card.dims;
        const facts = explanationFacts({
          label: card.label, ask, cue: card.overall, n: card.rate.n, suggestion: card.suggestion,
          rate: { per_tx_usd: d.per_tx_usd.median, total_usd: d.total_usd.median, ttl_hours: d.ttl_hours.median, x_total: card.overall === "high" ? d.total_usd.x_median : null },
        });
        card.explanation = await explain(facts, task_summary, { apiKey: env.SERV_API_KEY, fetchImpl: env.fetchImpl });
      }
      card.kite_task_summary = kiteTaskSummary(task_summary, card);
      card.serv = { model: SERV_MODEL, classify_request_id: classification.requestId ?? null, explain_request_id: card.explanation?.requestId ?? null };
      await store.putCheck(check_id, check);
      return json({ ...check, card });
    }

    // After the passkey: record approved / rejected so the rate updates.
    if (url.pathname === "/api/outcome" && request.method === "POST") {
      const outcome = body.outcome;
      if (!["approved", "rejected"].includes(outcome)) throw new RangeError('outcome must be "approved" or "rejected"');
      const check = await store.getCheck(String(body.check_id ?? ""));
      if (!check) return json({ error: "unknown check_id" }, 404);
      if (!check.classification.ok) return json({ error: "this check has no task type, so it can't feed the rate card" }, 409);

      // Global (pooled) outcomes require the ingest token and a Kite request id,
      // i.e. they come from the CLI after `kpass session status`. Everything else is a demo click.
      const verified = Boolean(env.INGEST_TOKEN) && request.headers.get("authorization") === `Bearer ${env.INGEST_TOKEN}` && Boolean(body.kite_request_id);
      const scope = verified ? "global" : scopeFor(sid);
      if (!scope) throw new RangeError("demo outcomes need a demo session id");

      const record = {
        id: crypto.randomUUID(), task_type: check.classification.task_type, task_summary: check.task_summary,
        ...check.ask, outcome, source: verified ? "kpass-session" : "going-rate-demo", seeded: false,
        kite_verified: verified, kite_request_id: verified ? String(body.kite_request_id) : undefined,
        scope, at: new Date().toISOString(),
      };
      await store.appendOutcome(record);
      return json({ recorded: record });
    }

    return json({ error: "not found" }, 404);
  } catch (err) {
    if (err instanceof RangeError) return json({ error: err.message }, 400);
    return json({ error: "internal error", detail: err.message }, 500);
  }
}
