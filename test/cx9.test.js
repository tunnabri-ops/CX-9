'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const CX9 = require('../src/cx9');
const MCP = require('../src/mcp');

const LOG = [
  ...Array.from({ length: 200 }, (_, i) => `2026-12-10T21:0${i % 10}:00 INFO request ${i} from 10.0.0.${i % 250} took ${i * 3}ms`),
  'WARN deprecated option "legacy" will be removed',
  'ERROR database connection refused at /srv/app/db.js:42',
  'ERROR database connection refused at /srv/app/db.js:42',
  'ERROR timeout waiting for cache shard 7',
  'tests: 118 passed, 2 failed',
  'see https://example.com/build/991 for details',
].join('\n');

test('stripAnsi removes colour codes and CRLF', () => {
  assert.equal(CX9.stripAnsi('\x1b[31mred\x1b[0m\r\nplain'), 'red\nplain');
});
test('estimateTokens grows with text and is 0 for empty', () => {
  assert.equal(CX9.estimateTokens(''), 0);
  assert.ok(CX9.estimateTokens('word '.repeat(100)) > CX9.estimateTokens('word'));
});
test('redact removes api keys, bearer tokens, passwords and JWTs', () => {
  const { text, redactions } = CX9.redact(
    'key sk-abcdefghijklmnopqrstuv Bearer abcdefghijklmnop password=hunter2 ' +
    'jwt aaaaaaaaaa.bbbbbbbbbb.cccccccccc ghp_abcdefghijklmnopqrstuvwx');
  assert.ok(redactions >= 5);
  for (const secret of ['sk-abcdefgh', 'hunter2', 'ghp_abcdefgh']) assert.ok(!text.includes(secret), secret);
});
test('redact removes a private key block', () => {
  const { text } = CX9.redact('-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----');
  assert.ok(!text.includes('abc123'));
});
test('classifyLine spots errors, warnings and passes', () => {
  assert.equal(CX9.classifyLine('ERROR boom'), 'error');
  assert.equal(CX9.classifyLine('warning: deprecated'), 'warning');
  assert.equal(CX9.classifyLine('all tests passed'), 'pass');
  assert.equal(CX9.classifyLine('just a line'), 'info');
});
test('templateOf collapses numbers, ips, paths and times', () => {
  assert.equal(
    CX9.templateOf('2026-12-10T21:05:00 INFO request 42 from 10.0.0.7 took 120ms'),
    CX9.templateOf('2026-12-11T09:00:00 INFO request 99 from 192.168.1.2 took 5ms'));
});
test('collapse counts repeated shapes', () => {
  const c = CX9.collapse(LOG);
  assert.ok(c[0].count >= 100, 'request lines collapse into one shape');
  assert.ok(c.some((x) => x.kind === 'error' && x.count === 2));
});
test('chunkText covers every line exactly once', () => {
  const chunks = CX9.chunkText(LOG, { lines: 50 });
  assert.equal(chunks[0].startLine, 1);
  assert.equal(chunks[chunks.length - 1].endLine, LOG.split('\n').length);
  assert.ok(chunks.every((c) => c.hash.length === 8));
});
test('BM25 search finds the error chunk, not the noise', () => {
  const hits = CX9.searchChunks(CX9.chunkText(LOG, { lines: 40 }), 'database connection refused');
  assert.ok(hits.length >= 1);
  assert.ok(hits[0].text.includes('database connection refused'));
  assert.ok(hits[0].score > 0);
});
test('search with no matching terms returns nothing', () => {
  assert.deepEqual(CX9.searchChunks(CX9.chunkText(LOG), 'zzzzqqqq'), []);
});
test('jsonShape describes a big array without dumping it', () => {
  const data = Array.from({ length: 5000 }, (_, i) => ({ id: i, title: 'item ' + i, done: i % 2 === 0 }));
  const shape = CX9.jsonShape(data);
  assert.equal(shape.type, 'array'); assert.equal(shape.length, 5000);
  assert.ok(shape.commonKeys.some((k) => k.key === 'title' && k.in === 5000));
  assert.ok(JSON.stringify(shape).length < 600);
});
test('summarize keeps errors, drops noise, fits the budget', () => {
  const s = CX9.summarize(LOG, { budgetTokens: 200 });
  assert.ok(s.summary.includes('database connection refused'));
  assert.ok(s.summary.includes('unique line shapes'));
  assert.ok(s.summaryTokens <= 220, `summary ${s.summaryTokens} tokens`);
  assert.ok(s.savedPercent > 70, `saved ${s.savedPercent}%`);
});
test('summarize redacts secrets before summarising', () => {
  const s = CX9.summarize('ERROR auth failed token=supersecretvalue123\n' + LOG);
  assert.ok(!s.summary.includes('supersecretvalue123'));
  assert.ok(s.redactions >= 1);
});
test('summarize reports JSON shape for JSON payloads', () => {
  const payload = JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ id: i, name: 'x' + i })));
  const s = CX9.summarize(payload, { budgetTokens: 300 });
  assert.ok(s.summary.includes('json shape'));
  assert.ok(s.savedPercent > 90);
});
test('diffOutputs finds new and fixed errors', () => {
  const before = 'ERROR old bug\nINFO ok\nINFO ok';
  const after = 'ERROR brand new bug\nINFO ok\nINFO ok\nINFO ok';
  const d = CX9.diffOutputs(before, after);
  assert.equal(d.newErrors.length, 1);
  assert.equal(d.fixedErrors.length, 1);
  assert.ok(d.changed.some((c) => c.from === 2 && c.to === 3));
});
test('vault add/list/search/stats/remove round-trip', () => {
  const v = CX9.createVault();
  const stored = v.add('ci', LOG + '\ntoken=should-not-stay');
  assert.equal(stored.name, 'ci');
  assert.ok(!v.get('ci').text.includes('should-not-stay'));
  assert.equal(v.list().length, 1);
  assert.ok(!('text' in v.list()[0]), 'list never returns full text');
  const hits = v.search('cache shard timeout');
  assert.ok(hits.length && hits[0].doc === 'ci');
  assert.equal(v.stats().documents, 1);
  assert.equal(v.remove('ci'), true);
  assert.equal(v.remove('ci'), false);
});
test('vault survives serialise/deserialise and same-name replace', () => {
  const v = CX9.createVault();
  v.add('a', 'first version'); v.add('a', 'second version');
  assert.equal(v.list().length, 1);
  const v2 = CX9.createVault(JSON.parse(JSON.stringify(v.toJSON())));
  assert.equal(v2.get('a').text, 'second version');
});
test('pack respects the token budget', () => {
  const v = CX9.createVault(); v.add('ci', LOG);
  const hits = v.search('request', { limit: 5 });
  const packed = CX9.pack(hits, 120);
  assert.ok(packed.included >= 1);
  assert.ok(packed.tokens <= 200);
});
test('MCP tools/list and cx9_summarize work over JSON-RPC', () => {
  const list = MCP.handle({ id: 1, method: 'tools/list' });
  assert.equal(list.result.tools.length, 4);
  const call = MCP.handle({ id: 2, method: 'tools/call',
    params: { name: 'cx9_summarize', arguments: { text: LOG, budget_tokens: 200 } } });
  const result = JSON.parse(call.result.content[0].text);
  assert.ok(result.summary.includes('database connection refused'));
});
test('CLI run stores output, prints only the summary, passes exit code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx9-'));
  const vault = path.join(dir, 'vault.json');
  let out = '', code = 0;
  try {
    out = execFileSync(process.execPath,
      [path.join(__dirname, '..', 'src', 'cli.js'), 'run', '--vault', vault, '--name', 'demo', '--',
       process.execPath, '-e', 'for(let i=0;i<300;i++)console.log("INFO line "+i);console.log("ERROR final boom");process.exit(3)'],
      { encoding: 'utf8' });
  } catch (e) { out = e.stdout; code = e.status; }
  assert.equal(code, 3);
  assert.ok(out.includes('ERROR final boom'));
  assert.ok(out.includes('stored as "demo"'));
  assert.ok(!out.includes('INFO line 150'), 'raw noise stays out of the printed summary');
  const search = execFileSync(process.execPath,
    [path.join(__dirname, '..', 'src', 'cli.js'), 'search', '--vault', vault, 'final', 'boom'], { encoding: 'utf8' });
  assert.ok(search.includes('ERROR final boom'));
  fs.rmSync(dir, { recursive: true, force: true });
});
