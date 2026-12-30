# InvoicePilot AI · ORBIT

**One job for a small supplier’s finance desk.** Reconcile an INR invoice batch, set aside exceptions and prepare the overdue reminders that still make sense after an interruption. If the buyer paid during the outage, the old reminder must disappear.

Future AGI Hacks · Problem 01, Real business problems · Track 01, Best agent for a real job

**[Try a live payment case](https://invoice-pilot-orbit.vercel.app/live.html)** · [Watch the 77-second walkthrough](https://invoice-pilot-orbit.vercel.app/) · [Trace screenshot](docs/trace.png) · [Evaluation screenshot](docs/scores.png)

Two invoices have the same balance. The receipt could settle either one. Choose invoice B, confirm the reference, then switch to A and confirm again. The unpaid invoice should change, the unrelated settlement should keep its trace, and the total should stay constant. Choose **New case** for a different amount. This public exercise uses generated records only.

![InvoicePilot running with five sample invoices](docs/cover.jpg)

## Run it from a clean checkout

Use **Node.js 24.12 or later in the 24.x line** and npm. Tested on Node 24.24.0. Network access is needed for the dependency install. The default demo runs locally without a key, model download, GPU or cloud account.

```sh
git clone https://github.com/deveshreddyp/InvoicePilot-ORBIT.git
cd InvoicePilot-ORBIT
npm ci --ignore-scripts
npm start
```

Open [the desk](http://127.0.0.1:4173) in a regular browser window. Use fictional records. The app binds only to loopback. It has no outbound messaging or payment integration. The SQLite file is unencrypted. Keep it off shared drives.

### Try the question that changed the result

Choose **New batch → Try ambiguity → Create batch → Run batch**. TX-21 can clear either of two ₹15,000 invoices. The answer cannot come from the amount. Omega compares both outcomes, asks for evidence, holds the payer and keeps working on other customers.

1. Stop the server and start it again, or reload the same browser. Open the receipt review. Both candidate balances are shown. There is no default choice.
2. Suppose a verified remittance record `BANK-548` names INV-110. Select that invoice and enter this fictional evidence reference. Confirm the choice. With no independent evidence, leave the hold in place.
3. Resume the batch. INV-110 settles, INV-105 remains outstanding and Cedar still has ₹3,850 due. Total draft balance is ₹18,850. The other four decisions keep their original trace IDs. Download the review packet to inspect the revision.
4. Repeat on a new batch, choosing INV-105 instead. The other invoice settles. A new decision depends on human evidence, while paise arithmetic remains deterministic.

The server accepts only a current revision and a safe candidate. It reassesses the invoice under a SQLite write lock, updates the original receipt in place, retires affected decisions and saves one evidence event. Exact retries are idempotent. Pending transfers, reversals, ambiguous split payments and unsupported input remain on hold. Changing a selection in the form resets the confirmation.

### Try to break the agent

1. Choose **New batch**, edit [the sample](example.json) or paste another ledger, and create the batch. Or just run the built-in sample. Each new batch gets its own key.
2. Click **Run batch**. Kill the server after two invoices. Restart with `npm start` in the same directory. Reload in the same browser profile at the same port. The original batch key and completed decisions return. An in-flight transaction may finish just before shutdown.
3. For the sample, select Aster. ₹42,000 less ₹15,000 already paid leaves a ₹27,000 draft. Click **Record payment**, enter a unique fictional receipt ID and confirm the remaining amount. The draft disappears immediately. The prior decision and trace ID remain in the audit history.
4. Click **Resume**. Aster settles and Meridian keeps its original trace. Nova stays on hold, Indigo waits and only Cedar receives a draft in the review packet, for ₹3,850. Without the late receipt, the sample has two drafts totalling ₹30,850.
5. Click **Inspect trace and checks** for actual local spans and evaluations. **Export review** downloads the completed batch, current drafts and superseded decisions as JSON. A downloaded copy is a snapshot. Re-export if the ledger changes.

### Try the same job in a terminal

```sh
node run.mjs example.json --delay-ms 1500
# Interrupt with Ctrl+C after the first decision, then run
node run.mjs --resume latest
node run.mjs --resume latest
```

The last command checks zero new invoices on a finished batch. For a predictable stop, use `--limit 2`. To choose an exact batch use `--resume KEY` with the key printed on the first line. The CLI shares the web server’s database and emits JSON Lines. The latest key is the most recently created batch. Use a specific key for concurrent work. Set `LEDGER_PATH` to change the file or `PORT` to change the web port.

## Where the agent can make a decision

- **Plan and act.** The next unfinished invoice becomes an Omega Core run. A local policy calls `match_ledger`. Clean items go directly to one of four restricted actions. When a payer has an unallocated note, `compare_allocations` simulates the remaining balance for every viable invoice. Safe alternatives trigger `request_clarification` before `hold`. Blocked notes go straight from comparison to hold. Each extra tool call appears in the trace. It can close a paid item, defer a current bill, hold an exception or prepare a draft. The action checks its scope. No generative model decides how much is owed.
- **Read uncertain notes.** Choose **New batch → Try missing reference**. A small Bernoulli naïve Bayes model trained on 64 fictional English notes highlights possible split payments, reversals and references, with word cues and an abstention option. These hints inform a reviewer. Every unallocated receipt still blocks automatic follow-up for that customer. The reviewer can resolve a safe match within the same batch. To bound work, up to three unresolved notes per payer are examined together. All other unmatched items keep the payer on hold. If source corrections are needed, start a separate corrected batch.
- **Keep the human in control.** A finance operator records new evidence and verifies exceptions. Every reminder is a review draft. Sending it and moving funds are outside this application.

### How it prevents unsupported claims

Integer paise, exact IDs, dates and recorded receipts determine each decision. Disputes, duplicate references, payer mismatches, unresolved receipts and overpayments trigger review. A fixed template restricts reminder wording. An independent reconciliation pass checks invoice identity, payment references, credited amount, balance, decision, ordered actions and exact draft text with Future AGI’s local Agent Learning Kit. For unallocated receipts it also checks the candidate list and the evidence request, bringing the total to nine. Candidate generation is shared by the guard and the planner, so external scenario tests check the planner independently. A failed or incomplete check blocks the write. A second check at commit time rejects work computed against an older ledger revision.

## Reproduce the evidence

The [review build](https://github.com/deveshreddyp/InvoicePilot-ORBIT/tree/2ccaa480beee1eb5fcf4012d3800380d750ebf6e) passed 61 tests, including two process-kill checkpoints and a full clarification replay. The [original submission](https://github.com/deveshreddyp/InvoicePilot-ORBIT/tree/41bb8a41abacc0ba11617f213c78f46e9159438e) and its [77-second video](docs/demo.mp4) show the late-payment case. The upgraded review flow adds two possible allocations and a durable human decision.

**Demo scope.** The public exercise runs Omega, TraceAI, ALK and temporary SQLite on generated records. Each request starts a fresh run for the selected seed. A confirmation replays that case, applies the simulated reference, closes and reopens the database, verifies saved decisions, resumes and retries the same answer. Each temporary directory is then removed. The local app demonstrates recovery across actual process termination and supports other fictional ledgers. The public endpoint accepts only a seed and a generated invoice choice.

```sh
npm test
npm run evaluate
node evaluation.mjs 618904
node probe.mjs
```

- **TraceAI.** [A full five-invoice export](docs/review.json) contains actual Omega run IDs, local FITracer spans, parent links, timings and guard results. An ordinary invoice has four spans. Investigation and clarification add one span each. OpenTelemetry exports to local memory. The web app and evaluation suite do not send hosted traces.
- **Regression benchmark.** [The default report](docs/benchmark.json) covers 16 batches of 14 recurring synthetic scenarios. A seeded generator varies dates, IDs, amounts and order. Scenario labels are kept outside the agent. Across 224 invoices the five checks per invoice passed 1,120 times. All six deliberately corrupted outputs were detected. These results measure a bounded synthetic suite. They give no estimate of field accuracy or contest rank.
- **A failure we fixed.** A mock reader correctly quoted an invoice ID in a pending-transfer note. The [original reader](https://github.com/deveshreddyp/InvoicePilot-ORBIT/blob/e1b3d6775bc9ff9db71101c52878d5f8d4d1c870/remittance.mjs) offered it as a suggestion. The ledger stayed on hold, but even that hint was misleading. The uncertainty filter now abstains before calling the reader. [Two local evaluation checks](docs/pending-transfer.json) went from 0/2 to 2/2. The regression is in `notes.test.mjs`.
- **Classifier scope.** On 24 additional hand-written intent examples the classifier gave 21 correct hints and abstained on three. It abstained on all 12 ambiguous or instruction-like examples. This is a small, synthetic, English-only check. Ambiguous wording may still fool a classifier.
- **Optional reader.** An already installed local Ollama instance with `qwen2.5:1.5b` can provide a verbatim quote. Set `PILOT_LOCAL_MODEL=1` before starting the web server. Only a synthetic note and candidate IDs go to loopback. Model failure falls back to manual review. The optional reader was tested with mocked responses. Live model quality is unverified.

### Future AGI platform

**14 of 14 recorded decisions passed** the [hosted Python evaluation](PLATFORM.md#hosted-decision-check) on 30 December 2026. For example, the duplicate receipt went to review, while a full payment split across transfers settled the invoice. Run `python3 decision_check.py` to replay the exact comparison offline and test it against 84 deliberately wrong or invalid outputs. The hosted check evaluates labels only. The local benchmark also checks amounts, steps and drafts.

Use [the platform guide](PLATFORM.md) to reproduce the isolated 14-case trace export and [dataset](docs/synthetic-cases.csv). The default `node platform.mjs` builds 15 FITracer spans without transmitting them. The optional authenticated exporter only handles the fixed synthetic smoke test. It never exports the interactive ledger, drafts, free-text notes or reviewer evidence. Only a verified workspace record establishes hosted ingestion.

## Data contract and limits

Use `YYYY-MM-DD` dates, an inclusive `asOf` date and positive integer paise. Use stable customer IDs. Invoice IDs are unique ignoring case. Each structured payment refers to one invoice. Multiple receipts may pay down one invoice. A missing reference takes `"invoice": null` and a nonempty `note` of up to 500 characters. Use up to 200 invoices and 2,000 receipts per batch. HTTP and CLI input are limited to 400,000 characters.

Checkpointing uses the SQLite write-ahead log and a unique batch/invoice pair. An interrupted computation may be retried. Only one active result can exist per pair. An exact retry of a late receipt is idempotent. Recording a new late payment applies only to a verified outstanding draft, up to its remaining balance. It retires the old result and appends an audit entry in one transaction. Reconciliation resumes on request. Separate batches are independent. There is no cross-batch deduplication, bank feed, production authentication or customer delivery.

## Project history

The recovered project-specific prototype dates to 29 December 2026, inside the build window. No project-specific work before 15 December was identified. Existing third-party tools include Node.js, SQLite, Omega Core, Agent Learning Kit, TraceAI and OpenTelemetry. OpenAI Codex assisted with implementation, tests, interface, documentation and demo preparation. All ledger examples are invented.
