# InvoicePilot on Future AGI

## Hosted decision check

On 30 December 2026 the Future AGI dataset summary showed **100%** for `invoicepilot_decision_v5`. We inspected all 14 datapoints individually. All 14 showed **Passed**. The workspace is private. The [source rows](docs/synthetic-cases.csv) and [Python evaluator](decision_check.py) let reviewers reproduce the comparison without an account.

| Recorded decision | Cases | Passed |
| --- | --- | ---: |
| Review | paid_dispute, missing_reference, wrong_payer, excess, same_customer_hold, case_mismatch, duplicate | 7/7 |
| Draft | unpaid, one_paisa, split_partial | 3/3 |
| Wait | due_today, future_partial | 2/2 |
| Settled | split_full, prepaid | 2/2 |

Omega produced the decisions locally. We entered the five columns into the dataset grid, reopened the dataset and compared all 70 fields with the CSV. The hosted Code evaluator compared the recorded response with the expected label. It did not run the agent, inspect balances, use the two local check counts or send traces to Observe. These cases cover a fixed synthetic batch and cannot establish performance on live invoices.

For a local replay, run `python3 decision_check.py` with Python 3.9 or newer. The script checks that the source data is unchanged before applying the hosted function. For each record it also tries the other three valid decisions, blank, null and an unknown label. Those 84 negative controls ran locally only.

To reproduce in an authorized Future AGI workspace, check the available allowance before any hosted run. Select **Evaluate → Add Evaluations → Create New Eval → Code → Python** and copy only the `evaluate` function. Map `input` to `input`, `output` to `response` and `expected` to `expected`. Leave the pass threshold at 50%. Valid exact matches receive 1 and all other combinations receive 0. Inspect each datapoint as well as the summary.

## Check the result offline

The web app and CLI keep traces in local storage. Use this separate example to preview a batch for Observe or create a static dataset for the platform. It accepts no filenames, browser input, customer records or database paths. Neither route requires a model API.

From the installed project folder, run

```sh
node platform.mjs
node platform.mjs --csv > InvoicePilot-ORBIT-Synthetic.csv
node --test platform.test.mjs
```

The first command reports a dry run with `sent: false`. It creates a fresh in-memory ledger using seed 20261230 from the benchmark. All 14 synthetic invoices go through Omega, the application guard and an independent set of five local Agent Learning Kit checks each. An incomplete run or a regression blocks export.

A separate Future AGI FITracer records the batch and each invoice step, including its independent checks, as they happen. This yields one parent and 14 child spans. The parent’s trace ID is regenerated for each run. The app’s finer-grained tool spans remain local.

During replay testing, a child span sometimes ended after its parent in the exported timestamps. The exporter now uses one epoch timestamp and a shared monotonic clock for every boundary. The test checks that each invoice starts after the previous one finishes, has a nonnegative duration and ends within the batch. Regenerating the CSV after the fix produced identical bytes.

The second command writes 14 rows of scenario labels, expected and observed decisions, and local check counts. To inspect them on a permitted workspace, use [Datasets → Add dataset → Upload a file](https://docs.futureagi.com/docs/dataset/guides/create-a-dataset). The score columns came from the local evaluator. Importing them creates a static dataset, not a hosted evaluation or an Observe trace. The sample tests ledger decisions only. It cannot measure model quality on live business data.

## Optional hosted trace

First confirm workspace permission, remaining **free** Observe capacity and any project policies. A workspace can have additional automatic processing or usage charges. Skip this command if free use is uncertain. Use an existing authorized workspace with no paid hooks or hosted evaluators configured for this project. Avoid entering workspace credentials in chat, screenshots, code, command arguments or the repository.

With `FI_API_KEY` and `FI_SECRET_KEY` already provided by your local secret manager, set `INVOICEPILOT_CONFIRM_FREE=yes` for this process only. On a POSIX shell the explicit opt-in command is

```sh
INVOICEPILOT_CONFIRM_FREE=yes node platform.mjs --send
```

The flag records the operator's allowance check. It cannot query billing or cap usage. This command generates another fresh run and sends one bounded OTLP/HTTP JSON request to the official Future AGI Cloud endpoint for project `invoicepilot-orbit-synthetic`. It refuses custom collector settings and redirects. Data includes generated trace/span IDs, timestamps, fixed operation and scenario labels, decisions and aggregate check counts. No receipt notes, customers, monetary amounts, drafts, full OpenTelemetry resources or local ledger IDs are transmitted.

The locked `@traceai/fi-core` 0.1.16 SDK supplies FITracer. Its built-in HTTP exporter targets a legacy route, so this example encodes the measured spans against the [current OTLP ingestion contract](https://docs.futureagi.com/docs/observe/reference/export-formats). This is a small custom exporter with no retry loop. The [Future AGI tracing guide](https://docs.futureagi.com/docs/cli/tracing-setup) describes workspace-scoped key pairs and verifying a specific run.

An acknowledged response means the collector returned HTTP 200 and reported no rejected spans or warnings. It cannot verify that Observe has indexed the trace. Open Observe in the same workspace and locate that exact trace ID under `invoicepilot-orbit-synthetic` to verify visibility. After any ambiguous failure, check before trying again. The automated tests mock the network and make no claim of live ingestion.
