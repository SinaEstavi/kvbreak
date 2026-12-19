# kvbreak

Find the first change that could cost you a prompt-cache hit.

Compare two requests, or scan a conversation with response usage attached. Get the affected JSON path, the downstream cache tiers and an estimate of the lost read discount. When a provider reports cache reads, see those measurements separately.

**Offline · zero runtime dependencies · Node ≥22.13 · MIT**

## See the key-order trap

```sh
npm ci
npm run build
node dist/cli.js demo
```

```text
break  KV-KEY-ORDER  $.tools[0].parameters.properties  tools → instructions → input
warn  KV-MIN-PREFIX-FLOOR  $.tools[0].parameters.properties  tools
openai  byte 82  0 B  sha256:efe3b98636d470eb → sha256:b20df39e18f4bce8
estimated  21 shared tokens  floor 1024  delta 0 tokens  1408 lost read tokens  $0.002112000
```

The two [before](fixtures/demo-before.json) and [after](fixtures/demo-after.json) requests have the same values. A line diff replaces the entire minified payload. A sorted JSON comparison shows no change. The tool schema actually serialises two properties in reverse order, just 82 bytes into the projected prefix.

With the bundled GPT-4.1 rates, losing 1,408 discounted reads would cost about $0.0021 for this request. A provider may normalise the keys. Only response usage can establish how many tokens it actually read from cache.

## Use it locally

After building, run `node dist/cli.js` in place of `kvbreak` below. Installation of development tools may need a package registry. Analysis never does.

```sh
kvbreak diff before.json after.json --provider auto
kvbreak diff before.json after.json --format json --fail-on warn
kvbreak scan calls.jsonl --format json --max-line-bytes 1048576
kvbreak explain KV-KEY-ORDER
kvbreak check-data --max-age-days 60
kvbreak demo --format json
kvbreak --help --json
kvbreak --version
```

Both `diff` and `scan` take `--provider auto|anthropic|openai|gemini`, `--format text|json`, `--prices table.json`, `--fail-on break|warn` and `--show-context N`. Defaults are auto, text, bundled prices, break and no excerpts.

| Exit | Meaning |
| --- | --- |
| 0 | Below threshold. The illustrative demo also exits 0. |
| 1 | At least one break, or a warning with `--fail-on warn`. Also used for failed freshness checks. |
| 2 | Invalid arguments, I/O, bad price file or invalid standalone request. |

### Protect the input

By default the CLI omits prompt text, model strings, tool arguments, arbitrary keys and input filenames, including in errors. Unknown path components appear as `[*]`. Fingerprints are the first 16 hexadecimal characters of SHA-256. They reveal equality and can be guessed for predictable inputs. Treat reports as sensitive.

**Only use `--show-context 40` in a trusted terminal.** It reveals up to 40 Unicode code points per side around the first differing byte. The maximum is 80 per side, before escaping control, formatting and line separator characters. This can expose real credentials. Keep it out of CI.

## Read a conversation

Use one chronological conversation per file. Each JSONL line is a request or a wrapper with a request and optional response. These synthetic counters illustrate the response shape.

```jsonl
{"request":{"model":"gpt-4.1","input":"example"},"response":{"usage":{"input_tokens":3000,"input_tokens_details":{"cached_tokens":2048}}}}
{"request":{"model":"gpt-4.1","input":"example"},"response":{"usage":{"input_tokens":3000,"input_tokens_details":{"cached_tokens":0}}}}
```

Here the static input is identical. The provider reports a fall from 2,048 cached tokens to zero. `KV-OBSERVED-DROP` flags a drop of at least half from a positive read count with an unchanged or append-only prefix. A miss alone cannot identify the cause.

- **Observed** values come only from response counters. Hit ratio equals cached input divided by total input. Anthropic totals add cache reads, cache creation and ordinary input. Missing denominators and inconsistent ratios yield `null`.
- **Estimated** values model prefix reuse before execution. The UTF-8 heuristic counts four ASCII bytes or three non-ASCII bytes per token, rounding the combined result up. Vendor tokenisers, media encoding, hidden content, cache placement and eviction can all change the result.
- **JSON** uses `schemaVersion: "1.0.0"`. Scan streams a single object containing `records` and a `summary`. Its observed ratio weights complete samples by total input. A missing observation is never counted as a miss.

The first request starts a baseline. A provider change, malformed line or oversized line resets it. Inspect `summary.malformed` and `summary.oversized` even on exit 0. Blank lines count as malformed. The byte cap is 10 MiB per line, including CR and excluding LF. Lower it with `--max-line-bytes`. Standalone files also have a 10 MiB cap. JSON nesting is limited to 64 containers.

## What the comparison means

| API | Projected order |
| --- | --- |
| Anthropic Messages | tools → system → messages |
| OpenAI Chat Completions | tools → leading system/developer messages → remaining messages |
| OpenAI Responses | tools → instructions → input |
| Gemini Interactions | tools → system_instruction → input |
| Gemini generateContent | tools → systemInstruction → contents |

Use an explicit provider for ambiguous requests. Bare `messages` and `input` default to OpenAI. Include the model to enable family floors and pricing.

With `previous_response_id`, `conversation`, `previous_interaction_id` or `cachedContent`, the server holds the prefix. kvbreak skips the turn’s history delta and leaves read loss `null` unless client-sent tools or instructions break.

Offsets are zero-based UTF-8 bytes in compact JSON for the three tier values joined by LF. Missing tools and history become empty arrays. Missing instructions become null, or an empty array for Chat. The projection ignores wire whitespace and top-level key order. JavaScript parsing normalises numeric keys, duplicate keys and number spellings. A setting-only change can have a null byte offset and identical hashes.

The first divergence in each changed tier gets a rule. A normal history append preserves the previous prefix. The [facts sheet](docs/public-facts-sheet.md) lists provider limits, coverage and sources. See [all rule fixtures](fixtures/rules.json) or run `kvbreak explain <RULE-ID>` for a remedy.

### Price a hypothetical miss

The estimate compares the smaller eligible length of the pair with the reusable part after the change. It multiplies lost read tokens by the difference between standard and cached input rates. Gemini 4 short extensions can reduce reuse by another 2,050 tokens. The estimate excludes cache creation premiums, storage, output, discounts and taxes. A changed model, missing floor or absent price can leave cost unknown. No bill or guaranteed saving is inferred.

`--prices table.json` replaces the whole table. Supply a non-empty JSON array, unique by provider and exact model. Rates are USD per million input tokens. The source is metadata only.

```json
[
  {
    "provider": "openai",
    "model": "gpt-4.1",
    "inputPerMillion": 2,
    "cachedPerMillion": 0.5,
    "asOf": "2026-12-19",
    "sourceUrl": "https://developers.openai.com/api/docs/models/gpt-4.1"
  }
]
```

## Library

```js
import { diffRequests, classifyBreak, scanJsonl } from 'kvbreak'

const previous = { model: 'gpt-4.1', instructions: 'A', input: 'same' }
const next = { ...previous, instructions: 'B' }
const firstBreak = classifyBreak(previous, next) // KV-SYSTEM-EDIT or null
const report = diffRequests(previous, next, { provider: 'openai' })

const summary = await scanJsonl('calls.jsonl', {
  async onRecord(record) {
    console.log(record.line, record.findings.map(f => f.id))
  }
})
```

`scanJsonl` accepts a path or an async iterable of byte or string chunks. It awaits each callback and retains the previous request and aggregate counters. Pass `prices`, `showContext` or `maxLineBytes` as needed. The root also exports `RULES`, `PROVIDER_SPECS`, `PRICE_TABLE`, `SCHEMA_VERSION` and `estimateTokens`.

The low-level `kvbreak/canonical` module exports `canonicalizeRequest`, `stableStringify` and `detectKeyOrderOnlyDiff`. **Canonical values and serialised strings contain private input.** Never log them.

## Verify a checkout

```sh
npm run typecheck && npm test && npm run check-data && npm run demo
```

The v0.1.0 suite has 66 tests, including three-turn conversations with server-held prefixes. The bundled data check validates primary-source hosts and UTC age locally. It runs weekly, on manual dispatch and before publishing. Refresh the dated rows after reviewing the linked sources.

---

## Companion Lab, Browser Tool & Podcast

![kvbreak architecture blueprint](docs/architecture-blueprint.webp)

- **7-Asset Engineering Hub (deck, video, quiz, flashcards & study guide):** [sinaestavi.com/lab/kvbreak/](https://sinaestavi.com/lab/kvbreak/)
- **Zero-Backend Browser Tool (offline prompt-cache diff, `connect-src 'none'`):** [sinaestavi.com/lab/tools/cache-diff/](https://sinaestavi.com/lab/tools/cache-diff/)
- **Podcast Deep Dive:** [English Episode #6](https://sinaestavi.com/podcast/cross-provider-prompt-cache-diagnostics/) · [Persian Episode #5](https://sinaestavi.com/fa/podcast/cross-provider-prompt-cache-diagnostics/)

*by Sina Estavi · [sinaestavi.com](https://sinaestavi.com/)*
