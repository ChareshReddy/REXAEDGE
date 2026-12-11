-- ============================================================================
-- PRODUCTION CATCH-UP: bring the production database to the testing schema
-- Generated 2026-12-11 from a read-only comparison of both databases.
--
-- Adds (production is missing these, testing has them):
--   tables   : server_allowlist, auth_login_attempts, server_assignments
--   sap_servers : owner_id, is_disabled, is_default, last_used_at, created_by,
--                 connection_test, owner_type
--   users       : is_disabled, disabled_at, disabled_by, default_server_id
--   plus indexes, row level security and policies, and the My activity index.
--
-- Built only from the repository migrations, in this order:
--   backend/schema/migration_user_owned_servers.sql
--   backend/schema/migration_server_connection_test.sql
--   supabase/migrations/20261207_server_management_roles.sql
--   backend/schema/migration_enable_rls_all_tables.sql
--   supabase/migrations/20261127_audit_logs_user_index.sql
--
-- SAFE: additive only (no DROP TABLE/COLUMN, no DELETE). Idempotent (safe to run
-- twice). One transaction: it applies fully or not at all.
-- Kept as they are: users.is_active and user_server_permissions.access_level
-- (only in production, no longer used by the app; not dropped, to keep data).
--
-- RUN MANUALLY in the production Supabase SQL Editor, AFTER A BACKUP.
--
-- AFTER RUNNING:
--   1. Admin > Allowlist: add the SAP host patterns. An EMPTY allowlist blocks
--      every SAP connection (the app denies by default).
--   2. Existing servers become admin-managed (owner_type = 'admin'); assign
--      users to them in Admin > Servers, or users will not see them.
-- ============================================================================

BEGIN;

-- 0. Prerequisites
DO $$
BEGIN
  IF to_regclass('auth.users') IS NULL THEN RAISE EXCEPTION 'Missing auth.users'; END IF;
  IF to_regclass('public.users') IS NULL THEN RAISE EXCEPTION 'Missing public.users'; END IF;
  IF to_regclass('public.sap_servers') IS NULL THEN RAISE EXCEPTION 'Missing public.sap_servers'; END IF;
END $$;

-- 1. sap_servers: ownership and lifecycle (migration_user_owned_servers.sql)
ALTER TABLE public.sap_servers ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES auth.users(id);
ALTER TABLE public.sap_servers ADD COLUMN IF NOT EXISTS is_disabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.sap_servers ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.sap_servers ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;
ALTER TABLE public.sap_servers ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES auth.users(id);

CREATE INDEX IF NOT EXISTS idx_sap_servers_owner_id ON public.sap_servers(owner_id);
CREATE INDEX IF NOT EXISTS idx_sap_servers_is_disabled ON public.sap_servers(is_disabled);
CREATE INDEX IF NOT EXISTS idx_sap_servers_is_default ON public.sap_servers(is_default);

-- 2. users: first-login flag and disabling (migration_user_owned_servers.sql)
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS is_disabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS disabled_by UUID REFERENCES auth.users(id);

CREATE INDEX IF NOT EXISTS idx_users_must_change_pwd ON public.users(must_change_password);
CREATE INDEX IF NOT EXISTS idx_users_is_disabled ON public.users(is_disabled);

-- 3. Server allowlist (migration_user_owned_servers.sql)
CREATE TABLE IF NOT EXISTS public.server_allowlist (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pattern TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('Sandbox', 'Development', 'Production', 'QA')),
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  created_by UUID REFERENCES auth.users(id)
);
CREATE INDEX IF NOT EXISTS idx_server_allowlist_type ON public.server_allowlist(type);
CREATE INDEX IF NOT EXISTS idx_server_allowlist_pattern ON public.server_allowlist(pattern);

-- 4. Sign-in lockout (migration_user_owned_servers.sql)
CREATE TABLE IF NOT EXISTS public.auth_login_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  failed_attempts INT NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);
CREATE INDEX IF NOT EXISTS idx_auth_login_attempts_email ON public.auth_login_attempts(email);
CREATE INDEX IF NOT EXISTS idx_auth_login_attempts_locked ON public.auth_login_attempts(locked_until);

-- 5. Connection test result (migration_server_connection_test.sql)
ALTER TABLE public.sap_servers ADD COLUMN IF NOT EXISTS connection_test JSONB DEFAULT NULL;

-- 6. Admin-managed vs user-owned servers (20261207_server_management_roles.sql)
ALTER TABLE public.sap_servers ADD COLUMN IF NOT EXISTS owner_type TEXT NOT NULL DEFAULT 'user';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'sap_servers_owner_type_check' AND conrelid = 'public.sap_servers'::regclass
  ) THEN
    ALTER TABLE public.sap_servers ADD CONSTRAINT sap_servers_owner_type_check CHECK (owner_type IN ('admin', 'user'));
  END IF;
END $$;

-- Existing servers have no owner: they become admin-managed (assign users in Admin > Servers)
UPDATE public.sap_servers SET owner_type = 'admin' WHERE owner_id IS NULL AND owner_type <> 'admin';

CREATE INDEX IF NOT EXISTS idx_sap_servers_owner_type ON public.sap_servers(owner_type);

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS default_server_id UUID REFERENCES public.sap_servers(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_users_default_server_id ON public.users(default_server_id);

CREATE TABLE IF NOT EXISTS public.server_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  server_id UUID NOT NULL REFERENCES public.sap_servers(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  assigned_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  is_default BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT uq_server_assignment UNIQUE (server_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_server_assignments_server ON public.server_assignments(server_id);
CREATE INDEX IF NOT EXISTS idx_server_assignments_user ON public.server_assignments(user_id);

-- 7. Row level security on every app table (migration_enable_rls_all_tables.sql)
ALTER TABLE IF EXISTS public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.sap_servers ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_server_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.server_modules ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.error_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.bom_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.server_allowlist ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.auth_login_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.server_assignments ENABLE ROW LEVEL SECURITY;

-- 8. Policies (final versions from 20261207; the backend uses the service role)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'server_allowlist'
      AND policyname = 'Allowlist viewable by authenticated users'
  ) THEN
    CREATE POLICY "Allowlist viewable by authenticated users" ON public.server_allowlist
      FOR SELECT USING (auth.role() = 'authenticated');
  END IF;
END $$;

DROP POLICY IF EXISTS "Users can manage own servers" ON public.sap_servers;
CREATE POLICY "Users can manage own servers"
  ON public.sap_servers FOR ALL
  USING (owner_type = 'user' AND owner_id = auth.uid())
  WITH CHECK (owner_type = 'user' AND owner_id = auth.uid());

DROP POLICY IF EXISTS "Assigned users can view admin servers" ON public.sap_servers;
CREATE POLICY "Assigned users can view admin servers"
  ON public.sap_servers FOR SELECT
  USING (
    owner_type = 'admin'
    AND EXISTS (SELECT 1 FROM public.server_assignments sa WHERE sa.server_id = sap_servers.id AND sa.user_id = auth.uid())
  );

DROP POLICY IF EXISTS "Users can read own server assignments" ON public.server_assignments;
CREATE POLICY "Users can read own server assignments"
  ON public.server_assignments FOR SELECT USING (user_id = auth.uid());

-- 9. My activity page speed (20261127_audit_logs_user_index.sql)
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id_created_at ON public.audit_logs (user_id, created_at DESC);

COMMIT;

-- Refresh the REST API's view of the schema
NOTIFY pgrst, 'reload schema';
