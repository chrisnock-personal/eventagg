-- 028_soft_delete_event_groups.sql
-- Deleting an event group hides it (deleted_at set) instead of removing rows,
-- so an editor or admin can restore it. Queries filter out hidden groups.
ALTER TABLE in_progress_events ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE completed_events   ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
