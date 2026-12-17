-- First-run admin onboarding state per organization (docs/internal/onboarding.md §5.1).
CREATE TABLE IF NOT EXISTS org_onboarding (
    org_id      TEXT PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
    status      TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'skipped')),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Existing deployments upgrading to this version must never be interrupted by
-- first-run onboarding if they already published a config, imported/captured
-- sessions, or created a study.
INSERT INTO org_onboarding (org_id, status)
SELECT o.id, 'completed'
FROM organizations o
WHERE o.active_config_version IS NOT NULL
   OR EXISTS (SELECT 1 FROM sessions s WHERE s.org_id = o.id)
   OR EXISTS (SELECT 1 FROM studies st WHERE st.org_id = o.id)
ON CONFLICT (org_id) DO NOTHING;
