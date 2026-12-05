-- Web dashboard sign-in rules (Settings → Security → Web dashboard access).
-- { "blockedRoles": ["employee", ...], "allowUsers": ["<profile uuid>", ...] }
-- Blocked roles can't sign in to the web dashboard (the desktop agent is unaffected);
-- allowUsers are people let in despite their role. Super Admins are never blocked.
ALTER TABLE public.workspace_settings ADD COLUMN IF NOT EXISTS web_login JSONB NOT NULL DEFAULT '{}'::jsonb;
