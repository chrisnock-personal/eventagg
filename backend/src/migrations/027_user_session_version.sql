-- 027_user_session_version.sql
-- Reversibility: ALTER TABLE users DROP COLUMN session_version;
--
-- Issue #22: a session JWT stays valid for its whole 8h TTL. Each session now
-- carries the user's session_version, and requireAuth compares it with this
-- column on every request. Logout, a password change or reset, and disabling
-- the account raise it, which ends every session issued before. Sessions from
-- before this migration carry no version and count as 0, so the upgrade itself
-- signs nobody out.
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0;
