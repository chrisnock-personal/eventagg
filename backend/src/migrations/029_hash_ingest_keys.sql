-- 029_hash_ingest_keys.sql
-- Ingest API keys are stored as SHA-256 hashes. Existing keys keep working:
-- their hash is computed here and the plaintext is cleared. The plaintext is
-- shown once, when a key is created or regenerated.
-- REDEPLOY NOTE: this migration runs on startup; no manual step is needed.
ALTER TABLE organisations ADD COLUMN IF NOT EXISTS ingest_api_key_hash TEXT;
UPDATE organisations
   SET ingest_api_key_hash = encode(sha256(convert_to(ingest_api_key, 'UTF8')), 'hex')
 WHERE ingest_api_key IS NOT NULL AND ingest_api_key_hash IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS organisations_ingest_api_key_hash_key
    ON organisations (ingest_api_key_hash) WHERE ingest_api_key_hash IS NOT NULL;
ALTER TABLE organisations ALTER COLUMN ingest_api_key DROP DEFAULT;
ALTER TABLE organisations ALTER COLUMN ingest_api_key DROP NOT NULL;
UPDATE organisations SET ingest_api_key = NULL WHERE ingest_api_key IS NOT NULL;
-- Keys recorded per raw event (the table was renamed from event_segments in 016) are hashed too. A 48-character value is a
-- plaintext key; a 64-character value is already a hash.
UPDATE raw_events
   SET ingest_api_key = encode(sha256(convert_to(ingest_api_key, 'UTF8')), 'hex')
 WHERE ingest_api_key IS NOT NULL AND length(ingest_api_key) = 48;
