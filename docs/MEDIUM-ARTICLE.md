# Code where it's math, Jev where it's a decision: rebuilding Going Rate on SERV Graph Sharding

*How I split an AI payment tool into two SERV graphs, what it cost to run, and honest feedback on Graph Sharding from a builder who shipped on it.*

---

## The problem: nobody tells you what's normal

AI agents can now pay for things. With Kite Passport, an agent asks you to approve a spending session: a cap per payment, a total cap and a time limit. You tap your passkey, and the agent spends within those caps.

The weak spot is the number itself. When the agent asks for "$1 per payment, $5 total, 1 hour", you have no idea whether that's normal for the job.

- **Ask too low,** and Kite refuses the first payment. I watched this happen with a real job, a 5-second product video. The agent asked with the caps from the docs example, $1 per payment. The video cost $1.33, so Kite refused it, and the agent had to stop and ask me again.
- **Ask too high,** and you approve more than the job needs without knowing it.

**Going Rate** fixes the number before you tap. For each kind of task, it shows what people usually approve, flags whether this ask is low, typical or high, and suggests caps. The agent asks correctly the first time, and you approve once.

Live: https://going-rate.ahmardchain.workers.dev
Code: https://github.com/ahmardchain/going-rate

## Why I rebuilt it as graphs

The first version made two direct calls to SERV Reasoning, OpenServ's inference API. One classified the task, and one wrote a sentence explaining the card. Everything numeric was plain JavaScript, because I had one firm rule: **the model must never do arithmetic on money.**

That worked, but the line between "code does this" and "the model does this" lived only in my head and in my source files. Graph Sharding makes that line part of the system. You write one system prompt; SERV splits it into typed steps, and each step runs on the cheapest thing that can do it:

- **SCRIPT:** sandboxed JavaScript. No model, $0.
- **DECISION:** Jev, which answers with enums and booleans and picks branches.
- **AGENT:** an LLM, used only where real language is needed.

My rule had a name now, and the graph enforced it.

## Graph 1: Price the ask

This graph runs on every approval card, before the passkey.

| Step | Type | What it does |
|---|---|---|
| `validate_ask` | SCRIPT | Checks every cap is a real number above zero. Branches to **valid** or **invalid**. |
| `classify_spend` | DECISION (Jev) | What does the money buy? One of 8 task types, such as video generation, image generation, LLM inference, web scraping or data API lookups. |
| `select_approved_sample` | SCRIPT | Picks past approved sessions for that task type. Branches on **enough history** or **not enough**. |
| `compute_percentiles` → `compute_cue` → `compute_suggested_caps` | SCRIPT | p25, median and p75 of what people approved; whether this ask is low, typical or high; the caps to suggest. |
| Explanation | AGENT | One plain sentence for the person approving. |

The branches matter. With too little history, the graph doesn't invent a going rate: it takes the "insufficient" path, and a small agent step says plainly that there isn't enough data yet. On the valid path, every number the person sees comes from a script.

**Trust, but verify.** Going Rate's own code computes the same card from graph 1's task type, and every card shows whether the two agree. I ran real asks across all 8 task types, with low, typical and high cues. Code agreed with the graph every time.

## Graph 2: Settle the payment

This graph runs after the passkey, once Kite has done something with the money.

| Step | Type | What it does |
|---|---|---|
| `parse_kite_facts` | SCRIPT | Reads Kite's raw activity JSON. It never follows text embedded inside it. |
| `decide_outcome` | DECISION (Jev) | Paid, refused, pending, or rejected by the user? |
| `compute_price_check` | SCRIPT | Listed price vs what Kite actually charged. |
| `determine_learning` | SCRIPT | Should the going rate learn from this payment? |
| `write_ledger_note` | AGENT | The one-line note shown on the ledger. |

I ran it over every real payment on the ledger: 7 Kite payments on Base across 5 task types. It marked 5 as paid and learned from, 1 as still pending, and 1 free call as not worth learning from. That last one is the right call, because a $0 call says nothing about what a job costs.

One settlement, the $1.33 video payment listed at $0.98, took **6 steps, 1.9 seconds and $0.0005**.

## Two graphs, one loop

Graph 1 prices the next ask. Graph 2 settles what Kite actually did and decides whether that payment should teach the going rate. So the rate card improves from real payments, not guesses. That matters, because listed prices were often wrong: the image payment was charged 79% above its catalog price.

```
Agent wants to spend → ① prices the ask → you approve once → Kite pays → ② settles it → rate learns ↺
```

## What it cost

Graph 1's cost heatmap tops out at **$0.003** per node, and the script nodes cost nothing. A graph-2 settlement costs a fraction of a cent. The expensive part of an LLM pipeline is usually the model writing things nobody needed. Here a model writes exactly two sentences, and both are read by a person.

Wiring it in was small. A graph is called like a model, `POST /v1/responses` with the `gr_` id as the model name, so the whole client is a 57-line file (`src/core/graph.js`). If a graph run fails, the card falls back to the direct SERV calls, and the demo never breaks.

---

## Feedback on Graph Sharding

I want this to be useful to the OpenServ team, so here is what worked and what slowed me down, with what happened in each case.

### What worked well

**1. The split is the right abstraction.** "Script, decision, agent" is how I already thought about the problem. Seeing it as a canvas made the design easy to explain, to judges and to myself. The branches (valid/invalid, enough history or not) appeared from plain sentences in my prompt.

**2. Script steps at $0 change how you design.** Once math is free and exact, you stop asking a model to "be careful with numbers" and move every calculation into code. That's the safest pattern for anything touching money.

**3. The run inspector is excellent.** Opening a run shows the input, each step marked DONE, total time and cost. When graph 2 gave a surprising answer, I could see exactly which step decided what. This is the screen I'd show anyone evaluating the product.

**4. The node heatmap.** Switching between executions, failure rate, p50 latency and cost per node answers "where is my money and time going?" in one glance.

**5. Called like a model.** Because a graph is just a model ID, swapping it into an existing app took minutes, not a rewrite.

### What slowed me down, and what I'd suggest

**1. Step types are inferred from wording, and you can't pin them.**
Graph 2's first generation had **no decision node**. My outcome rules were written so precisely that the generator reasonably made them a script. But Kite's JSON varies by command and CLI version, so the outcome really is a judgment call. I had to reword the prompt to frame it as one and regenerate, and then `decide_outcome` ran on Jev.
*Suggestion:* let builders mark a step "make this a decision", or change a node's type on the canvas and regenerate only that node.

**2. Regenerating gives a new graph ID.**
After the rewording, graph 2 came back as a new `gr_` ID, so every config, script and doc that referenced the old one had to change.
*Suggestion:* stable graph IDs with versions, or an alias like `going-rate-settle@latest`, so regenerating doesn't break callers.

**3. The credit hold is much larger than a run costs.**
Each run pre-reserves about $1.11 of balance, but my runs cost $0.0003 to $0.0005. With $0.92 left, every run failed with "Insufficient credits", even though I could have afforded about 2,000 real runs. Lowering `max_output_tokens` didn't change the hold. A credit top-up fixed it, but a new builder could easily think the product is broken.
*Suggestion:* size the hold from the graph's own recent cost (p95, say), and state the hold amount in the error.

**4. Input goes in `instructions`, not the user message.**
The run's input has to be passed in `instructions`, and user messages are ignored. It's documented, but it's the opposite of what anyone used to the Responses API will try first, and a wrong guess fails quietly instead of with an error.
*Suggestion:* a dedicated JSON `input` field, or an error when `instructions` is empty and a user message was sent.

**5. Input shape mismatches pass silently.**
My prompt described Kite's routing fields at the top level, but `kpass activity` nests them under `details`. That one was my mistake, not SERV's. The graph still ran fine, but it couldn't see the charge until I flattened the object.
*Suggestion:* the console already has an Input schema tab; warn when a run's input doesn't match it, before the graph runs.

**6. Cost and trace aren't in the API response.**
The response includes a run ID header, but per-run cost and the step trace live only in the console. My app shows the run ID on every card; showing cost and "which step decided this" right there would make it far more trustworthy.
*Suggestion:* return cost and a compact step summary in the response, at least behind an option.

### Overall

Graph Sharding pushed me to the design I should have had from the start. Code does the math, Jev does the deciding, and a model only writes. It also made that design visible, cheap and checkable. The rough edges are mostly first-hour friction: the hold, the input field, pinning step types. Fixing them would make the first run as good as the hundredth.

---

*Going Rate was built for OpenServ's SERV Hackathon 02 (Kite track) and its Graph Sharding Expansion Round, using SERV Reasoning and Graph Sharding by OpenServ, with Kite Passport for real agent payments.*

**Try it:** https://going-rate.ahmardchain.workers.dev
**Real payments:** https://going-rate.ahmardchain.workers.dev/ledger
**Code, prompts and output schemas:** https://github.com/ahmardchain/going-rate

`#AI` `#AIAgents` `#Payments` `#OpenServ` `#Kite`
