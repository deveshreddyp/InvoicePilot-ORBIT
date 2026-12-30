# InvoicePilot · Team ORBIT

AGI Hacks working prototype, 29 December 2026. A finance operator can reconcile a batch of fictional INR invoices, review exceptions and resume after interruption. This version cannot send messages or move money.

## Run locally

Use Node.js 24 with npm. Extract the files to a writable folder. In that folder run

```sh
npm ci --ignore-scripts
npm test
npm start
```

Open http://127.0.0.1:4173 in a regular browser window. The dependency install needs network access. No API keys or external accounts are needed for this demo. Keep the server local and use synthetic data only. SQLite stores records unencrypted in the working directory. The browser remembers the latest batch ID for this origin. Use the same browser profile, port and database to resume.

## Try the interruption

1. Click **Run batch**. Inspect INV-105. The ₹42,000 bill has a ₹15,000 receipt, so the draft requests ₹27,000.
2. Pause after two rows or stop the server with Ctrl+C during the run. Start it again from the same directory and reload the page. Click **Resume**. One in-flight result may have committed before shutdown.
3. Verify that the original trace IDs persist. The finished sample has two drafts totalling ₹30,850, one paid invoice, one open dispute and one invoice within terms. Only drafts have reminder text.
4. Use **New batch** to edit the JSON and try unseen examples. Copy a receipt with the same ID, change the due date or add a dispute. Creating a new batch intentionally starts an independent run.

## Data and decisions

See example.json. Invoice and receipt amounts are positive integer paise. Dates are YYYY-MM-DD. The asOf date is inclusive. Customer and invoice references must match exactly. Use stable customer IDs. Each receipt covers one invoice, and each invoice may have multiple receipts. The input limits are 200 invoices and 2,000 receipts per batch.

Omega Core runs a tool loop per invoice. A deterministic local provider calls match_ledger, reads the evidence and selects hold, defer, close_paid or prepare_reminder. The action validates the decision before making a record. Disputed, mismatched, duplicate, unallocated or excess payments require review. Unallocated receipts are also listed separately. Only past-due positive balances with clean evidence produce a templated draft. There is no live model inference in this version.

The SQLite primary key covers batch and invoice. A result, its trace ID and any draft commit together. Work interrupted before commit can run again. A duplicate insert cannot produce a second stored draft for that invoice in the same batch. This guarantee does not cover separate batches or external delivery. The test suite kills a child process mid-batch and checks the actual stored records after reopening.

## V3 · Missing payment references

An unallocated payment also pauses reminders for case variants of the customer ID. Only exact IDs can receive credit. The note reader skips common English reversal and negation phrases, conflicting known IDs and some additional invoice-like identifiers. This conservative filter can miss unusual wording or block innocent text. Review every suggestion. Use a new batch to recheck records already saved by a previous version.

Choose **New batch → Try missing reference → Create batch → Run batch**. TX-21 is now a payment with an unstructured note. INV-105 goes to review with the original note and the amount. Its reminder is suppressed. To resolve it, verify the payment yourself, then in a new batch remove the note and replace the null invoice with the confirmed ID. Do not combine drafts from different batches.

The optional receipt format uses `"invoice": null` and a nonempty `"note"` up to 500 characters. A missing reference holds all invoices for that customer. Multiple known invoice IDs or no exact match leave the note for manual review. Unsupported customers appear in the unallocated list.

The default is manual review. For optional local inference, use an already running local Ollama instance with qwen2.5:1.5b installed. Set PILOT_LOCAL_MODEL=1 in your environment before starting the server, then create a fresh batch. Only the synthetic note and its customer's candidate IDs are provided to the model on loopback. The model may propose a reference with a verbatim quote. Even a matching quote can be misleading, so a suggestion never credits an invoice or releases a draft. Each note's result is saved for reuse within that batch. Unavailable models fall back to manual review. Large batches with many notes may take time.

The automated tests use a mocked chat response. Actual model accuracy and hosted integrations remain unverified.

## Before a competition entry

- Evaluate the local model on unseen remittance notes including negations, reversals and split allocations.
- Configure organizer-approved Future AGI evaluation or observation and verify hosted trace evidence. The local trace IDs alone do not establish this.
- Validate unseen examples, document measured outcomes and record a short demo. Review all event requirements before publishing the repository and submitting.

OpenAI Codex assisted with implementation, interface, tests and documentation. All sample records are fictional. No project submission is included.

