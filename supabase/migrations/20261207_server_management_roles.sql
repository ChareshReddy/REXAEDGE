-- ============================================================================
-- IDEMPOTENT & TRANSACTIONAL MIGRATION: Server Management Roles
-- Migration: 20261207_server_management_roles.sql
--
-- Prerequisites (must already exist before running this migration):
--   1. public.users and public.sap_servers (backend/schema/supabase.sql or full_database_setup.sql)
--   2. public.sap_servers.owner_id (backend/schema/migration_user_owned_servers.sql or full_database_setup.sql)
--
-- IMPORTANT: DO NOT EXECUTE AUTOMATICALLY AGAINST PRODUCTION SUPABASE.
-- Review and run manually in the Supabase SQL Editor after taking a backup.
-- ============================================================================

BEGIN;

-- 0. Fail fast with a clear message before making any schema changes
DO $$
BEGIN
  IF to_regclass('auth.users') IS NULL THEN
    RAISE EXCEPTION 'Prerequisite missing: auth.users does not exist.';
  END IF;

  IF to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'Prerequisite missing: table public.users does not exist. Apply backend/schema/supabase.sql (or backend/schema/full_database_setup.sql) first.';
  END IF;

  IF to_regclass('public.sap_servers') IS NULL THEN
    RAISE EXCEPTION 'Prerequisite missing: table public.sap_servers does not exist. Apply backend/schema/supabase.sql (or backend/schema/full_database_setup.sql) first.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'sap_servers'
      AND column_name = 'owner_id'
  ) THEN
    RAISE EXCEPTION 'Prerequisite missing: column public.sap_servers.owner_id does not exist. Apply backend/schema/migration_user_owned_servers.sql (or backend/schema/full_database_setup.sql) first.';
  END IF;
END $$;

-- 1. Distinguish admin-managed servers from user-owned servers on public.sap_servers
ALTER TABLE public.sap_servers
  ADD COLUMN IF NOT EXISTS owner_type TEXT NOT NULL DEFAULT 'user';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'sap_servers_owner_type_check'
      AND conrelid = 'public.sap_servers'::regclass
  ) THEN
    ALTER TABLE public.sap_servers
      ADD CONSTRAINT sap_servers_owner_type_check
      CHECK (owner_type IN ('admin', 'user'));
  END IF;
END $$;

-- Backfill legacy rows with NULL owner_id as admin-managed servers
UPDATE public.sap_servers
SET owner_type = 'admin'
WHERE owner_id IS NULL AND owner_type <> 'admin';

CREATE INDEX IF NOT EXISTS idx_sap_servers_owner_type ON public.sap_servers(owner_type);

-- 2. Track per-user default server across both user-owned and admin-assigned servers
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS default_server_id UUID REFERENCES public.sap_servers(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_users_default_server_id ON public.users(default_server_id);

-- 3. Server Assignments table (links admin-managed servers to assigned users; use-only access)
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

-- 4. Row Level Security (RLS) for server_assignments and sap_servers
ALTER TABLE public.sap_servers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.server_assignments ENABLE ROW LEVEL SECURITY;

-- Restrict "Users can manage own servers" so users can only mutate their own ('user') servers
DROP POLICY IF EXISTS "Users can manage own servers" ON public.sap_servers;
CREATE POLICY "Users can manage own servers"
  ON public.sap_servers
  FOR ALL
  USING (owner_type = 'user' AND owner_id = auth.uid())
  WITH CHECK (owner_type = 'user' AND owner_id = auth.uid());

-- Assigned users can view (read-only) admin-managed servers assigned to them
DROP POLICY IF EXISTS "Assigned users can view admin servers" ON public.sap_servers;
CREATE POLICY "Assigned users can view admin servers"
  ON public.sap_servers
  FOR SELECT
  USING (
    owner_type = 'admin'
    AND EXISTS (
      SELECT 1
      FROM public.server_assignments sa
      WHERE sa.server_id = sap_servers.id
        AND sa.user_id = auth.uid()
    )
  );

-- Users can read their own server assignment rows (writes go through backend service_role)
DROP POLICY IF EXISTS "Users can read own server assignments" ON public.server_assignments;
CREATE POLICY "Users can read own server assignments"
  ON public.server_assignments
  FOR SELECT
  USING (user_id = auth.uid());

-- Notify PostgREST to reload schema cache
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ============================================================================
-- ROLLBACK REFERENCE (Manual use only)
-- ============================================================================
/*
BEGIN;
DROP POLICY IF EXISTS "Users can read own server assignments" ON public.server_assignments;
DROP POLICY IF EXISTS "Assigned users can view admin servers" ON public.sap_servers;
DROP POLICY IF EXISTS "Users can manage own servers" ON public.sap_servers;
DROP TABLE IF EXISTS public.server_assignments;
ALTER TABLE public.users DROP COLUMN IF EXISTS default_server_id;
ALTER TABLE public.sap_servers DROP CONSTRAINT IF EXISTS sap_servers_owner_type_check;
ALTER TABLE public.sap_servers DROP COLUMN IF EXISTS owner_type;
NOTIFY pgrst, 'reload schema';
COMMIT;
*/
