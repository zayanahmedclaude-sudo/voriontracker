// Outgoing notifications to Slack / Microsoft Teams incoming webhooks and a
// generic webhook. Failures are logged, never thrown at the caller.

import { getSettings, type Integrations } from './settings';

export type IntegrationKind = 'slack' | 'teams' | 'webhook';

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?$|.*\.internal$|.*\.local$)/i;

/** Throws a readable message when the URL can't be used for this integration. */
export function validateWebhookUrl(kind: IntegrationKind, raw: string) {
  let url: URL;
  try { url = new URL(String(raw || '').trim()); } catch { throw new Error('Paste the full webhook URL'); }
  if (url.protocol !== 'https:') throw new Error('Use an https:// URL');
  if (PRIVATE_HOST.test(url.hostname)) throw new Error('That address points inside your network');
  if (kind === 'slack' && url.hostname !== 'hooks.slack.com') throw new Error('Slack webhook URLs start with https://hooks.slack.com/');
  if (kind === 'teams' && !/(\.webhook\.office\.com|\.logic\.azure\.com|\.powerplatform\.com|\.powerautomate\.com)$/i.test(url.hostname)) {
    throw new Error('Use the Teams Workflows or incoming-webhook URL for your channel');
  }
  return url.toString();
}

async function post(kind: IntegrationKind, url: string, text: string, event: string) {
  const body = kind === 'webhook'
    ? { event, text, at: new Date().toISOString(), source: 'hourkeepr' }
    : { text };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  });
  if (!res.ok) throw new Error(`${kind} answered HTTP ${res.status}`);
}

export async function sendTest(kind: IntegrationKind, integrations: Integrations) {
  const target = integrations[kind];
  if (!target?.url) throw new Error('Not connected');
  await post(kind, target.url, 'HourKeepr is connected. Alerts and access requests will appear here.', 'test');
}

/** Fire-and-forget notification to every connected integration. */
export function notifyIntegrations(event: string, text: string) {
  void (async () => {
    try {
      const { integrations } = await getSettings();
      await Promise.all((['slack', 'teams', 'webhook'] as const).map(async (kind) => {
        const target = integrations[kind];
        if (!target?.url) return;
        if (kind === 'webhook' && (target as Integrations['webhook'])?.events === 'incidents' && !event.startsWith('incident')) return;
        try { await post(kind, target.url, text, event); }
        catch (e) { console.warn(`[integrations] ${kind} failed:`, (e as Error)?.message || e); }
      }));
    } catch (e) {
      console.warn('[integrations] skipped:', (e as Error)?.message || e);
    }
  })();
}
