-- Reviewer decisions for grouped security incidents (Incidents page).
-- Also created automatically by app/api/incidents/route.ts.
CREATE TABLE IF NOT EXISTS security_incident_status (
  incident_key TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open',
  note TEXT,
  snoozed_until TIMESTAMPTZ,
  updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
