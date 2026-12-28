-- Only one open (visible) group per policy and aggregation key.
-- Hidden (soft-deleted) groups are excluded so that new events open a new group
-- instead of appending to a hidden one.
DROP INDEX IF EXISTS idx_ipe_policy_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ipe_policy_key
    ON in_progress_events (policy_id, aggregation_key)
    WHERE deleted_at IS NULL;
