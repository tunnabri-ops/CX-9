---
name: cx-9
description: Keep large tool output (build logs, test runs, API payloads) out of the context window. Capture output into a local vault, read a small budget-fitted summary, BM25-search the full text only for the detail you need. Use whenever a command or file would dump more than ~200 lines into context.
---

# CX-9 — tool-output vault

## When to use

- Before running a command whose output is large or unpredictable
  (test suites, builds, `git log`, API responses, log files).
- When comparing a failing run against a previous one.
- When you need one detail from a huge output, not the whole thing.

## Workflow

1. Run through CX-9 instead of directly:
   `node src/cli.js run --name ci --budget 300 -- npm test`
   Only the summary enters context; the full (secret-redacted) output is
   stored in `./.cx9/vault.json`. The exit code is passed through.
2. If the summary raises a question, search the vault — never re-run the
   command just to see more output:
   `node src/cli.js search "connection refused" --budget 600`
3. For a file or payload you already have:
   `node src/cli.js summarize payload.json --budget 250`
   JSON gives you the shape (length, keys), not the payload.
4. Between two runs: `node src/cli.js diff old.log new.log`
   (exit 1 = new errors appeared).

## MCP

`node src/mcp.js` exposes `cx9_summarize`, `cx9_add`, `cx9_search`,
`cx9_diff` over stdio, sharing the CLI vault.

## Rules

- Trust the summary for triage, the vault search for evidence; quote exact
  lines from search results, not from memory of the summary.
- Summaries are extractive: if a failure might be phrased unusually, search
  the vault before concluding there is no error.
- Token counts are heuristic (~4 chars/token); treat budgets as approximate.
- Secrets are redacted before storage, but redaction is pattern-based —
  still never paste a vault file into a public place unreviewed.
