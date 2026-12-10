# CX-9

**Keep big tool output out of the AI context window.**

A coding agent runs your tests, reads a build log or fetches an API payload —
and thousands of lines land in its context window, most of them noise.
CX-9 captures that output into a local vault, redacts secrets, collapses
repeated lines, and hands back only a small summary that fits a token budget.
The full text stays on your machine, searchable when you actually need a detail.

Zero dependencies. No model calls, no network, no telemetry. Node ≥ 18.

> Inspired by [mksglu/context-mode](https://github.com/mksglu/context-mode),
> trending on GitHub. CX-9 is an original, dependency-free implementation of
> the same idea — deterministic extractive summaries instead of a plugin
> sandbox, so it works with any agent (or none) through a CLI and MCP.

## Quick start

```sh
git clone https://github.com/tunnabri-ops/CX-9
cd CX-9

# Run a command: full output goes to the vault, only the summary prints.
node src/cli.js run -- npm test
node src/cli.js run --name ci --budget 300 -- ./build.sh

# One-shot summary of a file (nothing stored)
node src/cli.js summarize examples/build.log --budget 200
node src/cli.js summarize examples/api-payload.json

# Search what was captured — BM25, budget-packed
node src/cli.js search "database connection refused"

# What changed between two runs?
node src/cli.js diff old.log new.log

# Web studio (paste output, summarise, search — all in the page)
node src/cli.js serve            # http://127.0.0.1:4179
```

Example output for the bundled 306-line build log:

```
[CX-9] 306 lines · 19152 chars · ~4788 tokens raw
signals: 4 error · 1 warning · 0 pass · 0 skip · 6 unique line shapes

errors (unique shapes):
  ERROR database connection refused at /srv/app/db.js:42
  ERROR timeout waiting for cache shard 7
  tests: 118 passed, 2 failed

repeated lines collapsed:
  ×300 2026-12-10T21:05:00 INFO request 0 from 10.0.0.0 took 476ms
…
[CX-9] ~4788 → ~183 tokens (96.2% smaller)
```

## How it works

1. **Redact first.** API keys (`sk-…`, GitHub/Slack/AWS tokens), bearer
   tokens, JWTs, `password=`/`token=` pairs and private-key blocks are
   replaced before anything is stored or printed.
2. **Collapse repeats.** Lines are normalised into shapes (timestamps, IPs,
   paths, numbers, hashes and URLs become placeholders), so 300 near-identical
   request lines become one `×300` entry.
3. **Extractive summary.** Signal counts, unique errors and warnings, the
   biggest repeats, the tail, and any URLs — trimmed lowest-priority-first
   until it fits your token budget. For JSON payloads you get the *shape*
   (array length, item kinds, common keys) instead of the payload.
4. **Search the vault.** Full text is chunked and BM25-ranked; `search`
   returns only the best chunks, packed into a budget.
5. **Diff runs.** Compare two outputs by line shape: which errors are new,
   which are fixed, which counts changed. Exits `1` when new errors appear,
   so it works as a CI gate.

The vault is a plain JSON file at `./.cx9/vault.json` (override with
`--vault PATH` or `CX9_VAULT`). `cx9 list` never prints document text;
`cx9 show NAME` prints the full redacted text when you ask for it.

## MCP server

For coding agents, CX-9 ships a zero-dependency MCP stdio server with four
tools — `cx9_summarize`, `cx9_add`, `cx9_search`, `cx9_diff`:

```json
{
  "mcpServers": {
    "cx-9": { "command": "node", "args": ["/path/to/CX-9/src/mcp.js"] }
  }
}
```

It shares the same vault file as the CLI.

## Library

```js
const CX9 = require('./src/cx9');
const s = CX9.summarize(bigLog, { budgetTokens: 300 });
console.log(s.summary, s.savedPercent);        // 96.2

const vault = CX9.createVault();
vault.add('ci', bigLog);
vault.search('cache timeout');                  // BM25 chunks
CX9.diffOutputs(yesterday, today).newErrors;    // what broke since
```

The core (`src/cx9.js`) also loads in the browser as `window.CX9` — that is
what the web studio uses.

## Honest limits

- Summaries are **extractive and deterministic**, not written by a model:
  CX-9 keeps the lines that look like errors/warnings/repeats/tail. A failure
  phrased in a way the signal patterns don't recognise can be summarised away
  — the full text is always in the vault, searchable.
- Token counts are a documented heuristic (~4 chars/token), not a specific
  model's tokenizer. Budgets are approximate.
- Redaction covers common secret shapes, not every possible credential
  format. Review before sharing a vault file.
- `cx9 run` captures stdout+stderr of a directly-spawned command (no shell
  pipes/redirection — wrap those in a script). It passes the exit code through.
- Search is BM25 over 40-line chunks, not semantic/vector search.

## Tests

```sh
node --test    # 20 tests: redaction, collapsing, BM25, budget fitting,
               # JSON shape, diff, vault, MCP, CLI run/search end-to-end
```

## License

MIT
