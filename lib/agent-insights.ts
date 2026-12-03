// Phase 6 additions to the desktop app's policy bundle: the AI tool list the
// agent matches on the device (only tool ids and seconds come back, never
// titles or prompts) and the integrity settings (known jiggler processes).
// Both are empty until migrations/20261212_insights.sql is applied, so older
// databases and older agents keep working unchanged.

import { queryRows } from './db';
import { isMissingSchema } from './access';
import { DEFAULT_WORKSPACE_ID } from './workforce-jobs';

export type AgentAiTool = { id: string; titles: string[]; apps: string[] };
export type AgentIntegrity = { enabled: boolean; jigglerProcesses: string[]; windowSec: number };
export type AgentInsightsBundle = { aiTools: AgentAiTool[]; integrity: AgentIntegrity };

/** Length of one input-statistics window the agent reports (seconds). */
export const INPUT_WINDOW_SEC = 300;

const lower = (list: unknown) => (Array.isArray(list) ? list : [])
  .map((v) => String(v || '').trim().toLowerCase())
  .filter(Boolean);

export async function getAgentInsightsBundle(workspaceId = DEFAULT_WORKSPACE_ID): Promise<AgentInsightsBundle> {
  const empty: AgentInsightsBundle = { aiTools: [], integrity: { enabled: false, jigglerProcesses: [], windowSec: INPUT_WINDOW_SEC } };
  try {
    const [tools, settings] = await Promise.all([
      queryRows(`SELECT id, title_keywords, app_names FROM ai_tools WHERE workspace_id = $1 ORDER BY name`, [workspaceId]),
      queryRows(`SELECT jiggler_processes FROM insights_settings WHERE workspace_id = $1`, [workspaceId]),
    ]);
    return {
      aiTools: tools
        .map((t: any) => ({ id: String(t.id), titles: lower(t.title_keywords), apps: lower(t.app_names) }))
        .filter((t) => t.titles.length || t.apps.length),
      integrity: { enabled: true, jigglerProcesses: lower(settings[0]?.jiggler_processes), windowSec: INPUT_WINDOW_SEC },
    };
  } catch (e) {
    if (isMissingSchema(e)) return empty;
    throw e;
  }
}
