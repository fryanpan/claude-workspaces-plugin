-- The sign-in service's three short-lived tables (README.md beside this
-- folder). A row is deleted when it is used; `expires_at` is in milliseconds,
-- and the cron trigger deletes what nobody used. Nothing here is an account.

-- One browser's trip to Google and back. 10 minutes.
CREATE TABLE attempts (
  state_hash TEXT PRIMARY KEY,
  cookie_hash TEXT NOT NULL,
  host TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_state TEXT NOT NULL,
  challenge TEXT NOT NULL,
  google_verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX attempts_expiry ON attempts (expires_at);

-- A finished sign-in, waiting for its board's server. 60 seconds.
CREATE TABLE grants (
  code_hash TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  profile TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX grants_expiry ON grants (expires_at);

-- One read of /userinfo. 60 seconds.
CREATE TABLE access_tokens (
  token_hash TEXT PRIMARY KEY,
  profile TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX access_tokens_expiry ON access_tokens (expires_at);
