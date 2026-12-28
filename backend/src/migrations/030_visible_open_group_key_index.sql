-- 030_visible_open_group_key_index.sql
-- The open-group uniqueness rule applies only to visible groups. A hidden
-- (soft-deleted) open group must not block a new open group with the same key.
DROP INDEX IF EXISTS idx_ipe_policy_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ipe_policy_key
    ON in_progress_events (policy_id, aggregation_key)
    WHERE deleted_at IS NULL;
