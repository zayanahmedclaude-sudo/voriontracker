// Phase 7.1 guard: every tenant API route export runs inside tenantRoute(), so
// requireAuth / device auth can bind the request to the caller's workspace.
// The platform console (app/api/platform/**) is cross-tenant on purpose.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.join(__dirname, '..');
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

function routeFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...routeFiles(p));
    else if (e.name === 'route.ts') out.push(p);
  }
  return out;
}

test('every tenant API route handler is wrapped in tenantRoute()', () => {
  const problems = [];
  let handlers = 0;
  for (const file of routeFiles(path.join(root, 'app'))) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
    if (rel.startsWith('app/api/platform/')) continue;
    const src = fs.readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const st of sf.statements) {
      const exported = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (ts.isFunctionDeclaration(st) && exported && st.name && METHODS.has(st.name.text)) {
        problems.push(`${rel}: export function ${st.name.text} is not wrapped`);
      }
      if (ts.isVariableStatement(st) && exported) {
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !METHODS.has(d.name.text)) continue;
          handlers++;
          const init = d.initializer;
          const ok = init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'tenantRoute';
          if (!ok) problems.push(`${rel}: export const ${d.name.text} is not tenantRoute(...)`);
        }
      }
      if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          if (METHODS.has(el.name.text)) problems.push(`${rel}: re-exported ${el.name.text} bypasses tenantRoute`);
        }
      }
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(handlers > 150, `expected the wrapped handlers to be found (got ${handlers})`);
});

test('API routes never hard-code the default workspace (use wsId() / the tenant context)', () => {
  const offenders = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.ts$/.test(e.name)) continue;
      const rel = path.relative(root, p).split(path.sep).join('/');
      // platform console is cross-tenant; announcements falls back for pre-ws tokens only
      if (rel.startsWith('app/api/platform/') || rel === 'app/api/announcements/route.ts' || rel === 'app/api/compliance/_lib.ts') continue;
      if (/\bDEFAULT_WORKSPACE_ID\b/.test(fs.readFileSync(p, 'utf8'))) offenders.push(rel);
    }
  })(path.join(root, 'app', 'api'));
  assert.deepEqual(offenders, []);
});
