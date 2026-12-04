-- Insights & protection (HourKeepr Phase 6): AI tool usage, activity
-- integrity, privacy & compliance (retention, legal holds, monitoring notice
-- versions and consent, employee data requests), developer API keys and
-- signed webhooks, incident alert rules and Briefing pins.
--
-- Additive only, except that employee_requests.kind gains two values
-- (data_export, data_erasure). Tenant-ready like 20261208_clients.sql: every
-- new table has a workspace_id that defaults to the single current workspace
-- and indexes that start with workspace_id (api_keys also has a unique index
-- on key_hash alone, because a request's key is looked up before its
-- workspace is known).
-- Prompts, typed text, URLs and window titles are never stored: the desktop
-- app matches AI tools on the device and sends only the tool id and seconds.
-- Needs 20261208_clients.sql first. Safe to run more than once.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. Phase 6 settings, one row per workspace.
CREATE TABLE IF NOT EXISTS insights_settings (
  workspace_id UUID PRIMARY KEY DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  -- Integrity: flag windows whose confidence is at or above this.
  integrity_threshold INT NOT NULL DEFAULT 80 CHECK (integrity_threshold BETWEEN 50 AND 99),
  -- Don't flag low input while a call or meeting app is in front.
  integrity_ignore_calls BOOLEAN NOT NULL DEFAULT TRUE,
  -- Process names (lower case, no .exe) that count as known jiggler or auto-clicker tools.
  jiggler_processes TEXT[] NOT NULL DEFAULT ARRAY[
    'mousejiggler', 'mouse jiggler', 'jiggler', 'move mouse', 'movemouse', 'caffeine', 'mousejiggle',
    'autoclicker', 'auto clicker', 'opautoclicker', 'gs auto clicker', 'gsautoclicker', 'fastclicker',
    'murgee', 'automouseclicker', 'tinytask', 'keepawake', 'dontsleep', 'insomnia', 'wiggle'
  ],
  -- Retention in days per data type (enforced nightly per workspace).
  -- Screenshots keep today's 14 days. Activity and recordings start at NULL
  -- ("keep everything") so applying this migration deletes nothing new; an
  -- admin chooses a period in Privacy & compliance.
  retention_screenshots_days INT NOT NULL DEFAULT 14 CHECK (retention_screenshots_days BETWEEN 1 AND 3650),
  retention_activity_days INT CHECK (retention_activity_days IS NULL OR retention_activity_days BETWEEN 7 AND 3650),
  retention_recordings_days INT CHECK (retention_recordings_days IS NULL OR retention_recordings_days BETWEEN 1 AND 3650),
  updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO insights_settings (workspace_id) VALUES ('00000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;

-- 2. AI tools: the maintainable list. Matching happens on the device.
CREATE TABLE IF NOT EXISTS ai_tools (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  -- Websites (lower case, no scheme). Blocking a tool adds these to website blocks.
  domains TEXT[] NOT NULL DEFAULT '{}',
  -- Browser tab titles: a title part (split on " - ", " | ", " — ") equal to one of these.
  title_keywords TEXT[] NOT NULL DEFAULT '{}',
  -- Desktop apps: process or app names (lower case, no .exe).
  app_names TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'not_reviewed' CHECK (status IN ('approved', 'not_reviewed', 'blocked')),
  is_builtin BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_tools_ws_name_idx ON ai_tools (workspace_id, lower(name));
CREATE INDEX IF NOT EXISTS ai_tools_ws_status_idx ON ai_tools (workspace_id, status);

INSERT INTO ai_tools (workspace_id, name, domains, title_keywords, app_names, is_builtin)
SELECT '00000000-0000-0000-0000-000000000001', t.name, t.domains, t.titles, t.apps, TRUE
FROM (VALUES
  ('ChatGPT', ARRAY['chatgpt.com', 'chat.openai.com'], ARRAY['chatgpt'], ARRAY['chatgpt']),
  ('Claude', ARRAY['claude.ai'], ARRAY['claude'], ARRAY['claude']),
  ('Gemini', ARRAY['gemini.google.com'], ARRAY['gemini', 'google gemini'], ARRAY[]::TEXT[]),
  ('Microsoft Copilot', ARRAY['copilot.microsoft.com', 'm365.cloud.microsoft'], ARRAY['microsoft copilot', 'copilot'], ARRAY['copilot', 'm365copilot']),
  ('Perplexity', ARRAY['perplexity.ai', 'www.perplexity.ai'], ARRAY['perplexity'], ARRAY['perplexity']),
  ('DeepSeek', ARRAY['chat.deepseek.com'], ARRAY['deepseek', 'deepseek - into the unknown'], ARRAY[]::TEXT[]),
  ('Grok', ARRAY['grok.com'], ARRAY['grok'], ARRAY[]::TEXT[]),
  ('Mistral Le Chat', ARRAY['chat.mistral.ai'], ARRAY['le chat mistral', 'le chat'], ARRAY[]::TEXT[]),
  ('Meta AI', ARRAY['meta.ai', 'www.meta.ai'], ARRAY['meta ai'], ARRAY[]::TEXT[]),
  ('Character.ai', ARRAY['character.ai'], ARRAY['character.ai'], ARRAY[]::TEXT[])
) AS t(name, domains, titles, apps)
ON CONFLICT DO NOTHING;

-- 3. AI tool time per person, tool and shift date (seconds).
CREATE TABLE IF NOT EXISTS ai_tool_usage (
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  tool_id UUID NOT NULL REFERENCES ai_tools(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  seconds INT NOT NULL DEFAULT 0 CHECK (seconds >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, employee_id, tool_id, day)
);
CREATE INDEX IF NOT EXISTS ai_tool_usage_ws_day_idx ON ai_tool_usage (workspace_id, day);
CREATE INDEX IF NOT EXISTS ai_tool_usage_ws_tool_day_idx ON ai_tool_usage (workspace_id, tool_id, day);

-- 4. Input statistics from the desktop app, one row per person per window
--    (about 5 minutes). Counts and timings only: never keys, text or positions on screen.
CREATE TABLE IF NOT EXISTS input_windows (
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  device_id TEXT,
  stats JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Server-side score (0-100) and the signals that produced it.
  score INT NOT NULL DEFAULT 0 CHECK (score BETWEEN 0 AND 100),
  signals TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, employee_id, window_start)
);
CREATE INDEX IF NOT EXISTS input_windows_ws_start_idx ON input_windows (workspace_id, window_start);

-- 5. Integrity flags: a run of suspicious windows, for a human to review.
CREATE TABLE IF NOT EXISTS integrity_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  device_id TEXT,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  signals TEXT[] NOT NULL DEFAULT '{}',
  confidence INT NOT NULL CHECK (confidence BETWEEN 0 AND 100),
  summary TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'cleared', 'confirmed')),
  reviewed_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS integrity_flags_ws_person_start_idx ON integrity_flags (workspace_id, employee_id, started_at);
CREATE INDEX IF NOT EXISTS integrity_flags_ws_status_idx ON integrity_flags (workspace_id, status, started_at DESC);

-- 6. Monitoring notice versions and each person's consent.
CREATE TABLE IF NOT EXISTS monitoring_notices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  version INT NOT NULL CHECK (version >= 1),
  body TEXT NOT NULL,
  -- The version string the desktop app already knows (version 1 only).
  legacy_version TEXT,
  published_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS monitoring_notices_ws_version_idx ON monitoring_notices (workspace_id, version);

INSERT INTO monitoring_notices (workspace_id, version, body, legacy_version, published_at)
VALUES ('00000000-0000-0000-0000-000000000001', 1,
  'This company-owned device is monitored for company data protection purposes. Activity such as app usage, screenshots, file and transfer metadata, and device security events may be recorded and reviewed by authorized company personnel.',
  '2026-07-26', '2026-07-26T00:00:00Z')
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS monitoring_consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  notice_version INT NOT NULL,
  device_id TEXT,
  source TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('agent', 'portal', 'imported')),
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS monitoring_consents_ws_person_version_idx ON monitoring_consents (workspace_id, employee_id, notice_version);

-- Earlier device acknowledgments of the original notice count as consent to version 1.
INSERT INTO monitoring_consents (workspace_id, employee_id, notice_version, device_id, source, accepted_at)
SELECT DISTINCT ON (a.employee_id) '00000000-0000-0000-0000-000000000001'::uuid, a.employee_id, 1, a.device_id, 'imported', a.acknowledged_at
FROM device_monitoring_acknowledgments a
JOIN public.profiles p ON p.id = a.employee_id
WHERE a.employee_id IS NOT NULL AND a.acknowledged_at IS NOT NULL
ORDER BY a.employee_id, a.acknowledged_at
ON CONFLICT DO NOTHING;

-- 7. Legal holds stop automatic deletion for one person.
CREATE TABLE IF NOT EXISTS legal_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  employee_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  placed_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  released_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS legal_holds_ws_active_idx ON legal_holds (workspace_id, employee_id) WHERE released_at IS NULL;

-- 8. Employee data requests: export and erasure join the existing request kinds.
ALTER TABLE employee_requests DROP CONSTRAINT IF EXISTS employee_requests_kind_check;
ALTER TABLE employee_requests ADD CONSTRAINT employee_requests_kind_check
  CHECK (kind IN ('timesheet_correction', 'screenshot_delete', 'score_dispute', 'manual_time', 'leave', 'shift_swap', 'data_export', 'data_erasure'));
-- One open data request of each kind per person.
CREATE UNIQUE INDEX IF NOT EXISTS employee_requests_one_pending_data_idx
  ON employee_requests (employee_id, kind) WHERE status = 'pending' AND kind IN ('data_export', 'data_erasure');

-- 9. Developer API keys (hashed; the key itself is shown once).
CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  -- First characters of the key, shown so people can tell keys apart.
  prefix TEXT NOT NULL,
  -- SHA-256 of the full key, hex.
  key_hash TEXT NOT NULL,
  -- { "people": "r", "hours": "r", "timesheets": "r", "clients": "r" }
  scopes JSONB NOT NULL DEFAULT '{}'::jsonb,
  rate_limit_per_min INT NOT NULL DEFAULT 60 CHECK (rate_limit_per_min BETWEEN 1 AND 6000),
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  last_used_ip TEXT,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS api_keys_hash_idx ON api_keys (key_hash);
CREATE INDEX IF NOT EXISTS api_keys_ws_idx ON api_keys (workspace_id, created_at DESC);

-- 10. Outgoing webhooks (HMAC-signed) and their delivery log.
CREATE TABLE IF NOT EXISTS webhooks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  url TEXT NOT NULL CHECK (url ~ '^https://'),
  description TEXT,
  -- Signing secret. Shown once when created; only its last characters afterwards.
  secret TEXT NOT NULL,
  events TEXT[] NOT NULL DEFAULT '{}',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS webhooks_ws_idx ON webhooks (workspace_id, active);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  webhook_id UUID NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  response_status INT,
  response_ms INT,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_ws_hook_idx ON webhook_deliveries (workspace_id, webhook_id, created_at DESC);
CREATE INDEX IF NOT EXISTS webhook_deliveries_ws_due_idx ON webhook_deliveries (workspace_id, next_attempt_at) WHERE status = 'pending';

-- 11. Incident alert rules: which event types notify admins and integrations.
--     A missing row means the rule is on.
CREATE TABLE IF NOT EXISTS alert_rules (
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  rule_key TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, rule_key)
);

-- 12. Charts pinned to a person's Briefing.
CREATE TABLE IF NOT EXISTS briefing_pins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES workspaces(id),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- { "report": "<chart key>", "params": {...}, "unit": "h", "rows": [[label, value], ...], "range": "..." }
  chart JSONB NOT NULL,
  position INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS briefing_pins_ws_user_idx ON briefing_pins (workspace_id, user_id, position);

COMMIT;
