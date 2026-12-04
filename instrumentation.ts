// Next.js instrumentation hook: runs once per server process.
// Captures every logged and unhandled API error for /api/metrics and the
// super admin Health page.

export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  // Per-workspace usage metering for the platform console (lib/usage-meter.ts).
  // The NEXT_RUNTIME test must wrap the import itself: this file is also built
  // for the Edge runtime, and webpack only drops the import (and `pg` with it)
  // from that bundle when the condition around it is statically false.
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.DATABASE_URL) {
    const { startUsageMeter } = await import('./lib/usage-meter');
    startUsageMeter();
  }
  const { recordError, formatLogArgs } = await import('./lib/runtime-metrics');
  const marker = Symbol.for('vorion.consoleErrorWrapped');
  const consoleAny = console as any;
  if (consoleAny[marker]) return;
  consoleAny[marker] = true;
  const original = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    try { recordError({ source: 'log', message: formatLogArgs(args) }); } catch {}
    original(...args);
  };
}

export async function onRequestError(
  error: unknown,
  request: { path: string; method: string },
  context: { routePath?: string; routeType?: string },
) {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { recordError } = await import('./lib/runtime-metrics');
  recordError({
    source: 'route',
    route: `${request.method} ${context.routePath || request.path}`,
    status: 500,
    message: error instanceof Error ? error.message : String(error),
  });
}
