-- The sign-in service's two short-lived tables and its write check (README.md
-- beside this folder). A row is deleted when it is used; `expires_at` is in
-- milliseconds, and the cron trigger deletes what nobody used. Nothing here is
-- an account. But for /health's one row, nothing is written until Google has
-- answered for somebody.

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

-- One row, rewritten at most once a minute: /health's proof that writes work.
CREATE TABLE health (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  written_at INTEGER NOT NULL
);
