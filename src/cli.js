#!/usr/bin/env node
'use strict';
/* CX-9 CLI — capture big output into a local vault, print only the summary.
 *   cx9 run -- npm test          run a command, store full output, print summary
 *   cx9 add build.log --name ci  store a file (or stdin) in the vault
 *   cx9 search "timeout"         BM25 search across the vault
 *   cx9 summarize file.log       one-shot summary, nothing stored
 *   cx9 diff old.log new.log     what line-shapes are new / fixed
 *   cx9 list | stats | show NAME | remove NAME | serve [--port 4179]
 * Vault: ./.cx9/vault.json (override with --vault PATH or CX9_VAULT). */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const CX9 = require('./cx9');

function vaultPath(args) {
  const i = args.indexOf('--vault');
  if (i >= 0 && args[i + 1]) return args[i + 1];
  return process.env.CX9_VAULT || path.join(process.cwd(), '.cx9', 'vault.json');
}
function loadVault(args) {
  const p = vaultPath(args);
  try { return CX9.createVault(JSON.parse(fs.readFileSync(p, 'utf8'))); }
  catch { return CX9.createVault(); }
}
function saveVault(args, vault) {
  const p = vaultPath(args);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(vault.toJSON()));
  return p;
}
function opt(args, name, dflt) { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; }
function readInput(file) {
  if (file && file !== '-') return fs.readFileSync(file, 'utf8');
  return fs.readFileSync(0, 'utf8');
}
const USAGE = `CX-9 ${CX9.VERSION} — keep big tool output out of the context window
usage:
  cx9 run [--name N] [--budget T] -- <command...>   run, store full output, print summary only
  cx9 add [file|-] [--name N]                       store output in the local vault
  cx9 summarize [file|-] [--budget T]               one-shot budget-fitted summary
  cx9 search <query...> [--limit N] [--budget T]    BM25 search the vault, budget-packed
  cx9 diff <old-file> <new-file>                    new / fixed / changed line shapes
  cx9 list | stats | show <name> | remove <name>
  cx9 serve [--port 4179]                           local web studio
vault: ./.cx9/vault.json (--vault PATH or CX9_VAULT)`;

async function main(argv) {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') { console.log(USAGE); return 0; }

  if (cmd === 'run') {
    const sep = args.indexOf('--');
    if (sep < 0 || !args[sep + 1]) { console.error('cx9 run needs: cx9 run -- <command...>'); return 2; }
    const command = args.slice(sep + 1);
    const name = opt(args, '--name', command.join(' ').slice(0, 60));
    const budget = Number(opt(args, '--budget', 400));
    const child = spawn(command[0], command.slice(1), { shell: false });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const code = await new Promise((res) => { child.on('error', (e) => { out += String(e); res(127); }); child.on('close', res); });
    const vault = loadVault(args);
    const stored = vault.add(name, out, { command: command.join(' '), exitCode: code });
    saveVault(args, vault);
    const s = CX9.summarize(out, { budgetTokens: budget });
    console.log(s.summary);
    console.log(`\n[CX-9] exit ${code} · stored as "${stored.name}" (${stored.lines} lines, ~${stored.tokens} tokens) · summary ~${s.summaryTokens} tokens (${s.savedPercent}% smaller)`);
    console.log(`[CX-9] search it: cx9 search "<words>"   ·   full text: cx9 show "${stored.name}"`);
    return code;
  }
  if (cmd === 'add') {
    const file = args.find((a) => !a.startsWith('--') && a !== opt(args, '--name', ''));
    const text = readInput(file);
    const vault = loadVault(args);
    const stored = vault.add(opt(args, '--name', file ? path.basename(file) : 'stdin'), text);
    saveVault(args, vault);
    console.log(JSON.stringify(stored, null, 2));
    return 0;
  }
  if (cmd === 'summarize') {
    const file = args.find((a) => !a.startsWith('--'));
    const s = CX9.summarize(readInput(file), { budgetTokens: Number(opt(args, '--budget', 400)) });
    console.log(s.summary);
    console.log(`\n[CX-9] ~${s.rawTokens} → ~${s.summaryTokens} tokens (${s.savedPercent}% smaller)`);
    return 0;
  }
  if (cmd === 'search') {
    const limit = Number(opt(args, '--limit', 5));
    const budget = Number(opt(args, '--budget', 800));
    const query = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--limit' && args[i - 1] !== '--budget' && args[i - 1] !== '--vault').join(' ');
    if (!query) { console.error('cx9 search needs a query'); return 2; }
    const hits = loadVault(args).search(query, { limit });
    if (!hits.length) { console.log(`[CX-9] no hits for "${query}" in the vault`); return 0; }
    const packed = CX9.pack(hits, budget);
    console.log(packed.text);
    console.log(`\n[CX-9] ${packed.included}/${packed.of} chunks · ~${packed.tokens} tokens (budget ${budget})`);
    return 0;
  }
  if (cmd === 'diff') {
    const [a, b] = args.filter((x) => !x.startsWith('--'));
    if (!a || !b) { console.error('cx9 diff needs two files'); return 2; }
    const d = CX9.diffOutputs(fs.readFileSync(a, 'utf8'), fs.readFileSync(b, 'utf8'));
    const show = (title, rows, fmt) => { if (rows.length) { console.log(`\n${title}:`); rows.slice(0, 20).forEach((r) => console.log('  ' + fmt(r))); } };
    console.log(`[CX-9] ${d.added.length} new shapes · ${d.removed.length} gone · ${d.changed.length} count changes`);
    show('NEW ERRORS', d.newErrors, (r) => `×${r.count} ${r.example}`);
    show('FIXED ERRORS', d.fixedErrors, (r) => `×${r.count} ${r.example}`);
    show('other new', d.added.filter((r) => r.kind !== 'error'), (r) => `×${r.count} ${r.example}`);
    show('count changes', d.changed, (r) => `${r.from} → ${r.to}  ${r.example}`);
    return d.newErrors.length ? 1 : 0;
  }
  if (cmd === 'list') { console.log(JSON.stringify(loadVault(args).list(), null, 2)); return 0; }
  if (cmd === 'stats') { console.log(JSON.stringify(loadVault(args).stats(), null, 2)); return 0; }
  if (cmd === 'show') {
    const doc = loadVault(args).get(args[0]);
    if (!doc) { console.error(`no document named "${args[0]}"`); return 1; }
    process.stdout.write(doc.text.endsWith('\n') ? doc.text : doc.text + '\n');
    return 0;
  }
  if (cmd === 'remove') {
    const vault = loadVault(args);
    if (!vault.remove(args[0])) { console.error(`no document named "${args[0]}"`); return 1; }
    saveVault(args, vault); console.log(`removed "${args[0]}"`); return 0;
  }
  if (cmd === 'serve') {
    const port = Number(opt(args, '--port', 4179));
    const webDir = path.join(__dirname, '..', 'web');
    const server = http.createServer((req, res) => {
      const url = req.url.split('?')[0];
      if (url === '/' || url === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(webDir, 'index.html')));
      }
      if (url === '/cx9.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(__dirname, 'cx9.js')));
      }
      res.writeHead(404); res.end('not found');
    });
    server.listen(port, '127.0.0.1', () => console.log(`CX-9 studio: http://127.0.0.1:${port}`));
    return 0;
  }
  console.error(`unknown command "${cmd}"\n\n${USAGE}`);
  return 2;
}
if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { if (code) process.exitCode = code; })
    .catch((e) => { console.error('cx9: ' + e.message); process.exitCode = 1; });
}
module.exports = { main };
