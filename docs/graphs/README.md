# Going Rate on SERV Graph Sharding

Going Rate's main operations run as two SERV Reasoning graphs. Each graph is a system prompt that SERV splits into typed steps: **script** (sandboxed JavaScript, no model, free), **decision** (Jev, booleans and enums only) and **agent** (an LLM; any model per step). A graph is called like a model, via `POST /v1/responses` with its `gr_` id as the model name and the run input in `instructions`.

| Graph | Runs | Steps (as the prompt asks for them) |
|---|---|---|
| **1. Price the ask** ([prompt](1-price-the-ask.prompt.md), [schema](1-price-the-ask.schema.json)) | every approval card (`/api/check`) | script: validate caps → **decision (Jev)**: task type, an 8-way enum → script: percentiles, cue and suggested caps → agent (small model): one-sentence explanation → script: Kite `--task-summary` |
| **2. Settle the payment** ([prompt](2-settle-the-payment.prompt.md), [schema](2-settle-the-payment.schema.json)) | after the passkey and payment (`going-rate settle`) | script: parse Kite's JSON → **decision (Jev)**: outcome (paid / refused per payment / refused total / pending / rejected) → script: listed vs charged delta, cap headroom → decision: should the going rate learn from this → agent (larger model): the ledger note |

Code does everything that is arithmetic or parsing; Jev takes the structured decisions; a model only writes the two sentences. Going Rate's own code still computes the same card from the graph's task type and the card shows whether the two agree.

## Set up (in the OpenServ console)

1. **Graphs → New graph.** Paste [`1-price-the-ask.prompt.md`](1-price-the-ask.prompt.md). Agent model: `gpt-6-luna`. Name: `going-rate-price-the-ask`. Click **Generate**.
2. In the graph's details panel, set **Output schema → Custom** to [`1-price-the-ask.schema.json`](1-price-the-ask.schema.json).
3. Repeat for graph 2 with [`2-settle-the-payment.prompt.md`](2-settle-the-payment.prompt.md) and [its schema](2-settle-the-payment.schema.json); name it `going-rate-settle-the-payment`. On the agent step that writes the note, pin a larger model.
4. Copy both `gr_` ids. They are model names, not secrets.

## Turn it on

- Hosted demo: both ids are set in `wrangler.toml` under `[vars]`, so every deploy runs cards through graph 1.
- Local: `GRAPH_PRICE_ID=gr_... GRAPH_SETTLE_ID=gr_... SERV_API_KEY=... npm run dev` (behind an HTTPS proxy, add `NODE_USE_ENV_PROXY=1`)
- Settle every real payment on the ledger: `GRAPH_SETTLE_ID=gr_... SERV_API_KEY=... node src/cli.js settle`

If a graph run fails, the card falls back to the direct SERV calls, so the demo never breaks.
