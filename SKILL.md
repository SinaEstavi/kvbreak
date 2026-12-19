---
name: kvbreak
description: Diagnose potential LLM prompt-cache breaks in local Anthropic, OpenAI and Gemini request JSON or conversation JSONL. Separate measured cache usage from estimated read loss.
---

# Analyse prompt-cache reuse

Use the installed `kvbreak` executable or `node dist/cli.js` in a built checkout.

1. Choose one ordered conversation. Keep the input on the local machine and omit `--show-context`.
2. Run `kvbreak diff before.json after.json --format json` for two raw requests or `kvbreak scan calls.jsonl --format json` for a log. Select `--provider` when the input lacks a model or has an ambiguous shape.
3. Check `schemaVersion` equals `1.0.0`. For scans, report skipped lines and provider changes before comparing counts. Exit 1 signals a finding. Exit 2 means the input or command failed.
4. Report the first affected path, tier, rule ID and downstream tiers. Use `kvbreak explain KV-KEY-ORDER` with the relevant ID for the remedy and citation.
5. Keep provider counters and hit ratios under observed. Label all static token counts and USD amounts estimated. Leave missing values unknown. Check the rate snapshot with `kvbreak check-data`.

Never send payloads to a provider, print raw prompts, log canonical values or rewrite the input. Use `kvbreak demo` to explain the method with synthetic data.
