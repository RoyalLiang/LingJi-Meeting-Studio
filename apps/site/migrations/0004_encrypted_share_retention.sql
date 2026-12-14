-- Preserve replay fences after expiry; index only rows that still need scrubbing.
CREATE INDEX IF NOT EXISTS encrypted_shares_pending_expiry ON encrypted_shares(expires_at) WHERE payload IS NOT NULL;
CREATE INDEX IF NOT EXISTS encrypted_shares_creator_retention ON encrypted_shares(created_at) WHERE creator_hash <> '';
CREATE TABLE IF NOT EXISTS encrypted_share_salt (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  salt TEXT NOT NULL
);
INSERT OR IGNORE INTO encrypted_share_salt VALUES (1, hex(randomblob(32)));
