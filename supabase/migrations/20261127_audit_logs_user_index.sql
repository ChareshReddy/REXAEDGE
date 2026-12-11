-- ============================================================================
-- Migration: index audit_logs by user for the "My activity" page
-- ============================================================================
-- Additive only. Speeds up GET /api/me/activity, which filters audit_logs by
-- user_id and sorts by created_at. No tables, columns or data are changed.
--
-- IMPORTANT: DO NOT EXECUTE AUTOMATICALLY AGAINST PRODUCTION SUPABASE.
-- Run it manually in the Supabase SQL editor after a backup.
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id_created_at
  ON public.audit_logs (user_id, created_at DESC);
