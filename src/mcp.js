#!/usr/bin/env node
'use strict';
/* CX-9 MCP stdio server — newline-delimited JSON-RPC, zero dependencies.
 * Tools: cx9_summarize, cx9_add, cx9_search, cx9_diff.
 * The vault file is CX9_VAULT or ./.cx9/vault.json in the working directory,
 * the same file the CLI uses. Secrets are redacted before storage. */
const fs = require('fs');
const path = require('path');
const CX9 = require('./cx9');

function vaultFile() { return process.env.CX9_VAULT || path.join(process.cwd(), '.cx9', 'vault.json'); }
function load() { try { return CX9.createVault(JSON.parse(fs.readFileSync(vaultFile(), 'utf8'))); } catch { return CX9.createVault(); } }
function save(v) { const p = vaultFile(); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v.toJSON())); }

const TOOLS = [
  { name: 'cx9_summarize', description: 'Summarise large tool output into a small budget-fitted extract (errors, warnings, collapsed repeats, tail, JSON shape). Secrets are redacted. Use instead of pasting raw logs into context.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, budget_tokens: { type: 'number' } }, required: ['text'] } },
  { name: 'cx9_add', description: 'Store large output in the local CX-9 vault under a name (secrets redacted first) so it can be searched later without entering context.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, text: { type: 'string' } }, required: ['name', 'text'] } },
  { name: 'cx9_search', description: 'BM25-search the CX-9 vault and return only the best chunks, packed into a token budget.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, budget_tokens: { type: 'number' } }, required: ['query'] } },
  { name: 'cx9_diff', description: 'Compare two outputs by line shape: which errors are new, which are fixed, what changed count.',
    inputSchema: { type: 'object', properties: { before: { type: 'string' }, after: { type: 'string' } }, required: ['before', 'after'] } },
];

function callTool(name, args) {
  args = args || {};
  if (name === 'cx9_summarize') return CX9.summarize(String(args.text || ''), { budgetTokens: args.budget_tokens || 400 });
  if (name === 'cx9_add') { const v = load(); const r = v.add(args.name, String(args.text || '')); save(v); return r; }
  if (name === 'cx9_search') {
    const hits = load().search(String(args.query || ''), { limit: args.limit || 5 });
    return { hits: hits.map(({ text, ...rest }) => rest), packed: CX9.pack(hits, args.budget_tokens || 800) };
  }
  if (name === 'cx9_diff') return CX9.diffOutputs(String(args.before || ''), String(args.after || ''));
  throw new Error(`unknown tool "${name}"`);
}
function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    if (method === 'initialize') return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'cx-9', version: CX9.VERSION } });
    if (method === 'notifications/initialized') return null;
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: TOOLS });
    if (method === 'tools/call') return reply({ content: [{ type: 'text', text: JSON.stringify(callTool(params.name, params.arguments)) }] });
    return fail(-32601, `method not found: ${method}`);
  } catch (e) { return fail(-32000, String(e.message || e)); }
}
if (require.main === module) {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk; let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim(); buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      const out = handle(msg);
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    }
  });
}
module.exports = { handle, TOOLS };
