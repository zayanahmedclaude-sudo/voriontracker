// Phase 7.1 lint: every SQL literal that reads or writes a tenant table must
// mention workspace_id (filter on read, value on insert), unless the line(s)
// just above carry a `tenant-sql: global (<reason>)` comment (cross-tenant on
// purpose) or `tenant-sql: scoped (<reason>)` (limited through a parent row
// that was checked in the caller's workspace just before).
//
// Scans app/, lib/, server/ with the TypeScript parser: sql`...` tagged
// templates and the first argument of queryRows(...) / <x>.query(...) when it
// is a string or template literal. Dynamic SQL built elsewhere is not visible
// here; the 7.2 RLS policies are the backstop for it.
//
// The sweep is incremental: tests/tenant-sql-baseline.json holds, per file, how
// many unswept sites are still allowed. A file may only go DOWN. Any new raw
// tenant query fails this test. After sweeping a file, regenerate with
//   UPDATE_TENANT_SQL_BASELINE=1 node --test tests/tenant-sql.test.js
// (it refuses to raise any count).
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.join(__dirname, '..');
const { tenant } = require('../lib/tenant-tables.json');
const BASELINE_FILE = path.join(__dirname, 'tenant-sql-baseline.json');
const TABLE_RE = new RegExp(
  `\\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\\s+(?:ONLY\\s+)?(?:public\\.)?"?(${[...tenant].sort((a, b) => b.length - a.length).join('|')})"?(?![\\w.])`,
  'gi',
);

function sourceFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx|js|cjs|mjs)$/.test(e.name) && !/\.test\.(ts|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

function literalText(node, sf) {
  if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let s = node.head.text;
    node.templateSpans.forEach((span, i) => { s += `$${i + 1}` + span.literal.text; });
    return s;
  }
  return null;
}

function isQueryCall(node) {
  if (!ts.isCallExpression(node) || !node.arguments.length) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text === 'queryRows';
  return ts.isPropertyAccessExpression(callee) && callee.name.text === 'query';
}

/** All unswept sites: [{ rel, line, tables }] */
function findViolations() {
  const out = [];
  for (const file of ['app', 'lib', 'server'].flatMap((d) => sourceFiles(path.join(root, d)))) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
    if (rel.startsWith('app/api/platform/') || rel.startsWith('lib/platform/')) continue; // cross-tenant console
    const src = fs.readFileSync(file, 'utf8');
    if (!/sql`|queryRows\(|\.query\(/.test(src)) continue;
    const lines = src.split(/\r?\n/);
    const kind = /\.(tsx)$/.test(file) ? ts.ScriptKind.TSX : /\.(js|cjs|mjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
    const check = (lit) => {
      const text = literalText(lit, sf);
      if (!text) return;
      const tables = [...new Set([...text.matchAll(TABLE_RE)].map((m) => m[1].toLowerCase()))];
      if (!tables.length || /workspace_id/i.test(text)) return;
      const line = sf.getLineAndCharacterOfPosition(lit.getStart(sf)).line; // 0-based
      const above = lines.slice(Math.max(0, line - 4), line + 1).join('\n');
      if (/tenant-sql:\s*(global|scoped)\b/.test(above)) return;
      out.push({ rel, line: line + 1, tables });
    };
    (function visit(node) {
      if (ts.isTaggedTemplateExpression(node) && ts.isIdentifier(node.tag) && node.tag.text === 'sql') check(node.template);
      else if (isQueryCall(node)) check(node.arguments[0]);
      ts.forEachChild(node, visit);
    })(sf);
  }
  return out;
}

test('tenant SQL mentions workspace_id (unswept sites may only decrease)', () => {
  const violations = findViolations();
  const counts = {};
  for (const v of violations) counts[v.rel] = (counts[v.rel] || 0) + 1;
  const baseline = fs.existsSync(BASELINE_FILE) ? JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')).files || {} : {};

  if (process.env.UPDATE_TENANT_SQL_BASELINE) {
    const raised = Object.entries(counts).filter(([f, n]) => n > (baseline[f] ?? 0) && Object.keys(baseline).length);
    assert.deepEqual(raised, [], 'refusing to raise the baseline: sweep these sites instead');
    const files = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
    fs.writeFileSync(BASELINE_FILE, JSON.stringify({
      note: 'Unswept tenant SQL sites per file (Phase 7.1). Counts may only go down. See tests/tenant-sql.test.js.',
      total: violations.length, files,
    }, null, 2) + '\n');
    return;
  }

  const over = [];
  for (const [file, n] of Object.entries(counts)) {
    if (n > (baseline[file] ?? 0)) {
      const sites = violations.filter((v) => v.rel === file).map((v) => `L${v.line} (${v.tables.join(', ')})`);
      over.push(`${file}: ${n} unswept > allowed ${baseline[file] ?? 0}: ${sites.join('; ')}`);
    }
  }
  assert.deepEqual(over, [], 'New tenant SQL without workspace_id. Filter by the caller\'s workspace or mark `// tenant-sql: global (reason)`.');
});

module.exports = { findViolations };
