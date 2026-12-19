# kvbreak 0.1.0 · public facts

Snapshot dated 19 December 2026. These are local planning assumptions. Provider behaviour and prices may change.

## What is measured

The scanner reads the following response counters. It ignores response text and never estimates missing counters from prompt length.

| API | Cached reads | Total input |
| --- | --- | --- |
| Anthropic | `usage.cache_read_input_tokens` | Sum of reads, `usage.cache_creation_input_tokens` and `usage.input_tokens` |
| OpenAI Chat | `usage.prompt_tokens_details.cached_tokens` | `usage.prompt_tokens` |
| OpenAI Responses | `usage.input_tokens_details.cached_tokens` | `usage.input_tokens` |
| Gemini Interactions | `usage.total_cached_tokens` | `usage.total_input_tokens` |
| Gemini generateContent | `usageMetadata.cachedContentTokenCount` | `usageMetadata.promptTokenCount` |

An observed drop means read tokens fell by at least 50% from a positive previous value. The comparison also requires stable projected content or an append, with the same model and monitored settings. This threshold is a kvbreak diagnostic choice. It cannot prove routing changes or eviction.

## What is estimated

- [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) orders tools, system and messages. The linter counts automatic cache control towards four marks, checks one-hour before five-minute lifetimes and warns for gaps over 20 content blocks. The beginning of the request is the initial boundary. Tool choice or thinking changes affect the message tier. Prefix floors include 1,024 for Sonnet 4.6, 2,048 for Opus 4.7 and 4,096 for Opus 4.6 and Haiku 4.5. Select newer families use 512. Without an explicit or automatic mark, Anthropic read loss is unknown.
- [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) depends on matching prefixes, model and settings. kvbreak uses the [1,024 minimum and 128-token increments](https://openai.com/index/api-prompt-caching/) as an estimate across both API shapes. Current model-specific placement and write policies can differ. Changes to the routing key, retention or `tool_choice` produce warnings.
- [Gemini context caching](https://ai.google.dev/gemini-api/docs/caching) informs the 4,096-token estimate for Gemini 4 Carbon, Neon, Hydrogen and Gemini 3.8, 3.6 and 3.1. kvbreak uses Carbon’s estimate for [Argon](https://ai.google.dev/gemini-api/docs/models/gemini-4-argon) because Google routes existing projects to Carbon. The floor for 2.5 Flash and Pro is 2,048. On Gemini 4, a follow-up adding under 2,050 tokens can trigger reprocessing of the prior tail at the standard rate. The diagnostic requires a visible append. Omitted thinking, tool work, outputs or server-side history can change the actual delta.

For [OpenAI conversation state](https://developers.openai.com/api/docs/guides/conversation-state), Gemini interaction chains and explicit caches, kvbreak skips the per-turn history delta and leaves read loss `null` unless client-sent tools or instructions break.

The tier sequences are comparison conventions. Internal provider serialisation is opaque. Case-sensitive object keys and array order matter to the projection. A key-order finding describes a possible miss even when two parsed objects have equal values.

## Rates and reproducibility

Run `npm test` for the 66 tests in v0.1.0, including three-turn fixtures for Responses, Interactions and generateContent.

The [bundled rates](../src/data/prices.ts) cover selected exact model names for standard input and cache reads. Sources are [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing), [GPT-4.1](https://developers.openai.com/api/docs/models/gpt-4.1), [GPT-4o mini](https://openai.com/index/api-prompt-caching/) and [Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing). Unknown rates stay null. Gemini's optional `models/` prefix is ignored for price lookup.

The bundled demo estimates 1,408 lost read tokens at a rate difference of $1.50 per million. That yields $0.002112 of potential lost discount. Both requests are synthetic. The demo has no measured cache result.

All analysis runs on local files. The tool has no runtime packages, provider credentials, telemetry, network requests, tokenizer downloads or payload rewriting. Hashes and offsets are diagnostic metadata. Excerpts reveal content only when explicitly enabled.
