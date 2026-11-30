CREATE TABLE encrypted_share_checks (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX encrypted_share_checks_expiry ON encrypted_share_checks(expires_at);
