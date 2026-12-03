// Test helper: load lib/*.ts files without a build step. Relative imports
// ('./x') resolve to lib/x.ts and share one instance per loader, so a test
// can configure lib/shifts (setWorkspaceShift) and the module under test sees
// the same state. `globals` (e.g. a replacement Intl) is injected into every module.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function createLoader(globals = {}) {
  const cache = new Map();
  const names = Object.keys(globals);
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const source = fs.readFileSync(path.join(__dirname, '../lib', file + '.ts'), 'utf8');
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
    const req = (name) => (name.startsWith('./') ? load(name.slice(2)) : name.startsWith('@/lib/') ? load(name.slice(6)) : require(name));
    new Function('require', 'module', 'exports', ...names, code)(req, module, module.exports, ...names.map((n) => globals[n]));
    return module.exports;
  }
  return load;
}

/** The Karachi overnight workspace (16:00 → 07:00) most of the older tests were written against. */
const KARACHI_OVERNIGHT = { timezone: 'Asia/Karachi', shiftStart: '16:00', shiftEnd: '07:00', workDays: [1, 2, 3, 4, 5], weekStart: 1 };

module.exports = { createLoader, KARACHI_OVERNIGHT };
