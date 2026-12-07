// SERV Reasoning Graph Sharding client.
//
// A graph is a system prompt that SERV split into typed steps (script, decision on
// Jev, agent). It is called like a model: POST /v1/responses with the graph's gr_ id
// as the model name. The run's input goes in `instructions`; user messages are ignored.
// Prompts and output schemas: docs/graphs/.
export const RESPONSES_URL = "https://inference-api.openserv.ai/v1/responses";

/** Text of a Responses API result (output_text, or the message parts). */
export function responseText(body) {
  if (typeof body?.output_text === "string") return body.output_text;
  const parts = [];
  for (const item of body?.output ?? []) {
    for (const c of item?.content ?? []) if (typeof c?.text === "string") parts.push(c.text);
  }
  return parts.join("");
}

/**
 * Run a graph once. Returns { ok: true, data, runId, ms } or { ok: false, error, status, runId, ms }.
 * runId is the x-openserv-request-id header: it opens the run in the console's Runs panel.
 */
export async function runGraph(graphId, input, { apiKey, fetchImpl = fetch, maxOutputTokens = 1200 } = {}) {
  const t0 = Date.now();
  let res;
  try {
    res = await fetchImpl(RESPONSES_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      // Outputs are short JSON; cap them. (SERV still reserves its own pre-run estimate,
      // about $1.11 per graph run, from the account balance before running.)
      body: JSON.stringify({ model: graphId, instructions: JSON.stringify(input), input: "Run the graph on the input in the instructions.", max_output_tokens: maxOutputTokens }),
    });
  } catch (err) {
    return { ok: false, error: `SERV unreachable: ${err.message}`, ms: Date.now() - t0 };
  }
  const runId = res.headers.get("x-openserv-request-id");
  const body = await res.json().catch(() => null);
  const ms = Date.now() - t0;
  if (!res.ok) return { ok: false, status: res.status, error: body?.error?.message ?? `HTTP ${res.status}`, runId, ms };
  const text = responseText(body);
  try {
    return { ok: true, data: JSON.parse(text), runId, ms, model: body?.model ?? graphId };
  } catch {
    return { ok: false, error: `graph returned non-JSON output: ${text.slice(0, 160)}`, runId, ms };
  }
}

/** The approval pool in the compact shape graph 1 expects: { task_type: [{ per_tx_usd, total_usd, ttl_hours, outcome }] }. */
export function compactPool(records) {
  const pool = {};
  for (const r of records) {
    if (!r.task_type || !["approved", "rejected"].includes(r.outcome)) continue;
    (pool[r.task_type] ??= []).push({ per_tx_usd: r.per_tx_usd, total_usd: r.total_usd, ttl_hours: r.ttl_hours, outcome: r.outcome });
  }
  return pool;
}
