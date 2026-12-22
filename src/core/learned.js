// Closes the loop between the two SERV graphs. Graph 2 ("Settle the payment") decides,
// for each real Kite payment, whether the going rate should learn from it. This module
// turns those decisions into a per-task-type price floor that graph 1's card must respect:
// a per-payment cap below what Kite actually charged for one call of that type would be
// refused (session_rule_exceeded), however the approval percentiles look.
//
// Plain arithmetic over ledger rows. No model sees or produces these numbers.

const roundUpCents = (v) => Math.ceil(v * 100 - 1e-9) / 100;
const money = (v) => `$${v < 1 ? v.toFixed(v < 0.01 ? 3 : 2) : v.toFixed(2)}`;

/**
 * Real charges graph 2 chose to learn from, by task type.
 * Only rows graph 2 marked paid with learn=true and a positive charge count.
 * @returns {{ [taskType: string]: { floor_usd: number, n: number, top: object } }}
 */
export function learnedPrices(rows = []) {
  const out = {};
  for (const r of rows) {
    const s = r?.settle;
    if (!s || s.learn !== true || s.outcome !== "paid") continue;
    const charged = Number(r.charged_usd);
    if (!r.task_type || !Number.isFinite(charged) || charged <= 0) continue;
    const entry = (out[r.task_type] ??= { floor_usd: 0, n: 0, top: null });
    entry.n++;
    if (charged > entry.floor_usd) {
      entry.floor_usd = charged;
      entry.top = { charged_usd: charged, listed_usd: r.listed_usd ?? null, service: r.service ?? null, at: r.at ?? null,
        tx_url: r.tx_url ?? null, tx_hash: r.tx_hash ?? null, note: s.note ?? null, run_id: s.run_id ?? null, graph_id: s.graph_id ?? null };
    }
  }
  return out;
}

/** Suggested caps raised, if needed, so one payment can cover the highest learned charge. */
export function withFloor(suggestion, learned) {
  if (!suggestion || !learned?.floor_usd) return suggestion;
  const floor = roundUpCents(learned.floor_usd);
  if (suggestion.per_tx_usd >= floor) return suggestion;
  return { ...suggestion, per_tx_usd: floor, total_usd: Math.max(suggestion.total_usd, floor), raised_by_learned_price: true };
}

/**
 * Applies graph 2's learned price to a card built by `buildCard` (mutates and returns it).
 * - card.learned: the evidence (highest learned charge, its tx, graph 2's note)
 * - an ask whose per-payment cap is below that charge is cued low, with the reason
 * - the suggestion's per-payment cap never goes below that charge
 */
export function applyLearned(card, learned) {
  if (!card || !learned?.floor_usd) return card;
  const floor = learned.floor_usd;
  const ask = card.ask?.per_tx_usd;
  const below = Number.isFinite(ask) && ask < floor;
  card.learned = { floor_usd: floor, n: learned.n, ask_below_floor: below, evidence: learned.top, source: "graph 2 (Settle the payment)" };

  if (below) {
    const before = card.overall;
    card.dims.per_tx_usd.cue = "low";
    if (before === "in_line" || before === "unknown") card.overall = "low";
    card.learned.changed_cue = card.overall !== before ? { from: before, to: card.overall } : null;
    // The real charge replaces buildCard's generic "may be refused" note for the per-payment cap.
    card.notes = card.notes.filter((n) => !/per-payment cap is below/i.test(n));
    card.notes.unshift(`Kite charged ${money(floor)} for one ${String(card.label ?? card.task_type).toLowerCase()} call (graph 2 learned this from a real payment). A ${money(ask)} per-payment cap would be refused, and the agent would have to ask again.`);
  }
  card.suggestion = withFloor(card.suggestion, learned);
  return card;
}
