/* CX-9 — keep big tool output out of the context window.
 * Deterministic, zero-dependency core shared by Node and the browser:
 * redact secrets, collapse repeated lines, chunk + BM25-search the full
 * text locally, and emit a small budget-fitted extractive summary.
 * No model calls, no network, no telemetry. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CX9 = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const VERSION = '1.0.0';

  /* ---------- basics ---------- */
  function stripAnsi(text) {
    return String(text == null ? '' : text)
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
      .replace(/\r\n?/g, '\n');
  }
  // Rough, documented heuristic: ~4 chars/token for prose, denser for code.
  function estimateTokens(text) {
    const s = String(text == null ? '' : text);
    if (!s) return 0;
    const words = s.split(/\s+/).filter(Boolean).length;
    return Math.max(1, Math.round(Math.max(s.length / 4, words * 1.3)));
  }
  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0');
  }
  function linesOf(text) {
    const s = stripAnsi(text);
    return s === '' ? [] : s.replace(/\n$/, '').split('\n');
  }

  /* ---------- secret redaction (runs before anything is stored) ---------- */
  const SECRET_PATTERNS = [
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:private-key]'],
    [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:api-key]'],
    [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED:github-token]'],
    [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-key]'],
    [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED:slack-token]'],
    [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]'],
    [/((?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]'],
    [/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED:jwt]'],
  ];
  function redact(text) {
    let out = String(text == null ? '' : text), count = 0;
    for (const [re, rep] of SECRET_PATTERNS) {
      out = out.replace(re, (...m) => { count++; return rep.includes('$1') ? rep.replace('$1', m[1]) : rep; });
    }
    return { text: out, redactions: count };
  }

  /* ---------- line classification & templates ---------- */
  const SIGNALS = [
    ['error', /\b(error|failed|failure|exception|traceback|fatal|panic|denied|not found|enoent|econnrefused)\b/i],
    ['warning', /\b(warn|warning|deprecated|deprecation)\b/i],
    ['pass', /\b(pass|passed|ok|success|succeeded|✓|✔)\b/i],
    ['skip', /\b(skip|skipped|ignored)\b/i],
  ];
  function classifyLine(line) {
    for (const [name, re] of SIGNALS) if (re.test(line)) return name;
    return 'info';
  }
  // Normalise volatile parts so "retry 3 for 10.0.0.1" and "retry 4 ..." collapse.
  function templateOf(line) {
    return line.trim()
      .replace(/https?:\/\/\S+/g, '<url>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, '<uuid>')
      .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?\b/g, '<time>')
      .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '<ip>')
      .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
      .replace(/\b[0-9a-f]{16,}\b/gi, '<hash>')
      .replace(/(\/[\w.@-]+)+/g, '<path>')
      .replace(/\b\d+(\.\d+)?(ms|s|m|kb|mb|gb|%)?\b/gi, '<n>');
  }
  function collapse(text) {
    const map = new Map();
    for (const line of linesOf(text)) {
      if (!line.trim()) continue;
      const t = templateOf(line);
      const e = map.get(t) || { template: t, example: line.trim(), count: 0, kind: classifyLine(line) };
      e.count++; map.set(t, e);
    }
    return [...map.values()].sort((a, b) => b.count - a.count);
  }

  /* ---------- chunking + BM25 search ---------- */
  function chunkText(text, opts) {
    const size = (opts && opts.lines) || 40;
    const lines = linesOf(text), chunks = [];
    for (let i = 0; i < lines.length; i += size) {
      const body = lines.slice(i, i + size).join('\n');
      chunks.push({ id: 'c' + chunks.length, startLine: i + 1, endLine: Math.min(lines.length, i + size),
        text: body, hash: fnv1a(body) });
    }
    return chunks;
  }
  function tokenize(s) { return String(s).toLowerCase().match(/[a-z0-9_][a-z0-9_.-]*/g) || []; }
  function searchChunks(chunks, query, opts) {
    const limit = (opts && opts.limit) || 5;
    const q = [...new Set(tokenize(query))];
    if (!q.length || !chunks.length) return [];
    const docs = chunks.map((c) => tokenize(c.text));
    const avg = docs.reduce((a, d) => a + d.length, 0) / docs.length || 1;
    const df = {}; q.forEach((t) => { df[t] = docs.filter((d) => d.includes(t)).length; });
    const k1 = 1.4, b = 0.75;
    return chunks.map((c, i) => {
      const tf = {}; docs[i].forEach((t) => { tf[t] = (tf[t] || 0) + 1; });
      let score = 0; const hits = [];
      for (const t of q) {
        if (!tf[t]) continue; hits.push(t);
        const idf = Math.log(1 + (chunks.length - df[t] + 0.5) / (df[t] + 0.5));
        score += idf * (tf[t] * (k1 + 1)) / (tf[t] + k1 * (1 - b + b * docs[i].length / avg));
      }
      return { id: c.id, doc: c.doc || null, startLine: c.startLine, endLine: c.endLine,
        score: Math.round(score * 1000) / 1000, hits, text: c.text };
    }).filter((r) => r.score > 0).sort((a, b2) => b2.score - a.score).slice(0, limit);
  }

  /* ---------- JSON shape (never dump a 5 MB payload into context) ---------- */
  function jsonShape(value, depth) {
    depth = depth || 0;
    if (Array.isArray(value)) {
      const kinds = {};
      value.forEach((v) => { const k = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v; kinds[k] = (kinds[k] || 0) + 1; });
      const keys = {};
      value.forEach((v) => { if (v && typeof v === 'object' && !Array.isArray(v)) Object.keys(v).forEach((k) => { keys[k] = (keys[k] || 0) + 1; }); });
      return { type: 'array', length: value.length, itemKinds: kinds,
        commonKeys: Object.entries(keys).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => ({ key: k, in: n })),
        first: depth < 2 && value.length ? jsonShape(value[0], depth + 1) : undefined };
    }
    if (value && typeof value === 'object') {
      const out = { type: 'object', keys: {} };
      for (const [k, v] of Object.entries(value).slice(0, 40)) {
        out.keys[k] = depth < 2 && v && typeof v === 'object' ? jsonShape(v, depth + 1)
          : { type: v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v,
              ...(Array.isArray(v) ? { length: v.length } : {}),
              ...(typeof v === 'string' && v.length <= 80 ? { sample: v } : {}) };
      }
      return out;
    }
    return { type: value === null ? 'null' : typeof value, sample: typeof value === 'string' && value.length > 80 ? value.slice(0, 80) + '…' : value };
  }
  function tryJson(text) {
    const s = stripAnsi(text).trim();
    if (!/^[[{]/.test(s)) return null;
    try { return JSON.parse(s); } catch { return null; }
  }

  /* ---------- extractive, budget-fitted summary ---------- */
  function analyse(text) {
    const clean = stripAnsi(text), lines = linesOf(clean);
    const counts = { error: 0, warning: 0, pass: 0, skip: 0, info: 0 };
    lines.forEach((l) => { if (l.trim()) counts[classifyLine(l)]++; });
    const collapsed = collapse(clean);
    return { bytes: clean.length, lines: lines.length, tokens: estimateTokens(clean),
      counts, uniqueTemplates: collapsed.length, collapsed,
      urls: [...new Set(clean.match(/https?:\/\/[^\s"')]+/g) || [])].slice(0, 10) };
  }
  function summarize(text, opts) {
    opts = opts || {};
    const budget = opts.budgetTokens || 400;
    const { text: safe, redactions } = redact(stripAnsi(text));
    const a = analyse(safe), lines = linesOf(safe);
    const head = [];
    head.push(`[CX-9] ${a.lines} lines · ${a.bytes} chars · ~${a.tokens} tokens raw` +
      (redactions ? ` · ${redactions} secret(s) redacted` : ''));
    head.push(`signals: ${a.counts.error} error · ${a.counts.warning} warning · ${a.counts.pass} pass · ${a.counts.skip} skip · ${a.uniqueTemplates} unique line shapes`);
    const json = tryJson(safe);
    if (json !== null) head.push('json shape: ' + JSON.stringify(jsonShape(json)));
    const sections = [];
    const pick = (kind, title, max) => {
      const seen = new Set(), out = [];
      for (const l of lines) {
        if (classifyLine(l) !== kind || !l.trim()) continue;
        const t = templateOf(l); if (seen.has(t)) continue; seen.add(t);
        out.push(l.trim().slice(0, 240)); if (out.length >= max) break;
      }
      if (out.length) sections.push({ title, lines: out });
    };
    pick('error', 'errors (unique shapes)', 12);
    pick('warning', 'warnings (unique shapes)', 6);
    const repeats = a.collapsed.filter((c) => c.count >= 3).slice(0, 6);
    if (repeats.length) sections.push({ title: 'repeated lines collapsed',
      lines: repeats.map((c) => `×${c.count} ${c.example.slice(0, 200)}`) });
    const tail = lines.filter((l) => l.trim()).slice(-5).map((l) => l.trim().slice(0, 240));
    if (tail.length) sections.push({ title: 'tail', lines: tail });
    if (a.urls.length) sections.push({ title: 'urls', lines: a.urls });
    // Fit the budget: drop lowest-priority section lines first, keep head+errors.
    const render = () => head.concat(sections.flatMap((s) => ['', s.title + ':', ...s.lines.map((l) => '  ' + l)])).join('\n');
    let guard = 0;
    while (estimateTokens(render()) > budget && guard++ < 500) {
      let trimmed = false;
      for (let i = sections.length - 1; i >= 0; i--) {
        if (sections[i].lines.length > (i === 0 ? 1 : 0)) { sections[i].lines.pop(); trimmed = true; break; }
        if (sections[i].lines.length === 0) { sections.splice(i, 1); trimmed = true; break; }
      }
      if (!trimmed) break;
    }
    const out = render();
    return { summary: out, rawTokens: a.tokens, summaryTokens: estimateTokens(out),
      savedPercent: a.tokens ? Math.round((1 - estimateTokens(out) / a.tokens) * 1000) / 10 : 0,
      redactions, analysis: { lines: a.lines, bytes: a.bytes, counts: a.counts, uniqueTemplates: a.uniqueTemplates } };
  }

  /* ---------- diff two runs (what is NEW since last time?) ---------- */
  function diffOutputs(before, after) {
    const shape = (t) => { const m = new Map(); collapse(redact(stripAnsi(t)).text).forEach((c) => m.set(c.template, c)); return m; };
    const A = shape(before), B = shape(after);
    const added = [...B.values()].filter((c) => !A.has(c.template));
    const removed = [...A.values()].filter((c) => !B.has(c.template));
    const changed = [...B.values()].filter((c) => A.has(c.template) && A.get(c.template).count !== c.count)
      .map((c) => ({ example: c.example, from: A.get(c.template).count, to: c.count, kind: c.kind }));
    return { added, removed, changed,
      newErrors: added.filter((c) => c.kind === 'error'),
      fixedErrors: removed.filter((c) => c.kind === 'error') };
  }

  /* ---------- vault: named documents, searchable, serialisable ---------- */
  function createVault(data) {
    const docs = (data && data.docs) || [];
    return {
      docs,
      add(name, text, meta) {
        const { text: safe, redactions } = redact(stripAnsi(text));
        const doc = { name: String(name || 'doc-' + (docs.length + 1)), addedAt: new Date().toISOString(),
          meta: meta || {}, redactions, bytes: safe.length, lines: linesOf(safe).length,
          tokens: estimateTokens(safe), hash: fnv1a(safe), text: safe };
        const i = docs.findIndex((d) => d.name === doc.name);
        if (i >= 0) docs[i] = doc; else docs.push(doc);
        return { name: doc.name, bytes: doc.bytes, lines: doc.lines, tokens: doc.tokens, redactions, hash: doc.hash };
      },
      list() { return docs.map(({ text, ...rest }) => rest); },
      get(name) { return docs.find((d) => d.name === name) || null; },
      remove(name) { const i = docs.findIndex((d) => d.name === name); if (i < 0) return false; docs.splice(i, 1); return true; },
      search(query, opts) {
        const chunks = docs.flatMap((d) => chunkText(d.text, opts).map((c) => ({ ...c, doc: d.name })));
        return searchChunks(chunks, query, opts);
      },
      stats() {
        return { documents: docs.length, bytes: docs.reduce((a, d) => a + d.bytes, 0),
          lines: docs.reduce((a, d) => a + d.lines, 0), tokens: docs.reduce((a, d) => a + d.tokens, 0),
          redactions: docs.reduce((a, d) => a + d.redactions, 0) };
      },
      toJSON() { return { version: 1, docs }; },
    };
  }
  // Pack search hits into a token budget for one agent reply.
  function pack(hits, budgetTokens) {
    const budget = budgetTokens || 800, out = []; let used = 0;
    for (const h of hits) {
      const header = `--- ${h.doc || ''} ${h.id} lines ${h.startLine}-${h.endLine} (score ${h.score})\n`;
      let block = header + h.text;
      if (used + estimateTokens(block) > budget) {
        if (out.length) break;
        // First hit alone exceeds the budget: truncate it to fit, never overflow.
        const room = Math.max(0, (budget - estimateTokens(header)) * 4);
        block = header + h.text.slice(0, room) + '\n…[truncated to budget]';
      }
      out.push(block); used += estimateTokens(block);
    }
    return { text: out.join('\n\n'), tokens: used, included: out.length, of: hits.length };
  }

  return { VERSION, stripAnsi, estimateTokens, fnv1a, redact, classifyLine, templateOf,
    collapse, chunkText, tokenize, searchChunks, jsonShape, tryJson, analyse, summarize,
    diffOutputs, createVault, pack };
});
