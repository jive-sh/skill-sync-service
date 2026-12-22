-- Machines are named by their Jive machine key, and each daemon proves the key at the start of every session.
--
-- A sign-in gives a device token, which now only starts sessions: the daemon asks for a challenge with it, jive-daemon
-- signs the challenge with the machine key, and the service answers with a session token that every other request
-- carries (`MachineSessionRequest` in @jive-sh/skill-sync).

-- An ID given by migration 0002's last fallback, `machine-<n>`, was made up, not chosen: such a machine has no ID until
-- someone gives it one, at its next `skill-sync login --id <id>` or on the dashboard. The placeholder stays in `id` so
-- the column keeps its NOT NULL and UNIQUE without rebuilding `machines`, which every other table references; nothing
-- shows it. Only migration 0002 made rows with `created_at` 0.
ALTER TABLE machines ADD COLUMN needs_id INTEGER NOT NULL DEFAULT 0;
UPDATE machines SET needs_id = 1
  WHERE created_at = 0 AND id GLOB 'machine-[0-9]*' AND substr(id, 9) NOT GLOB '*[^0-9]*';

-- One challenge per session start, good once and for minutes, for the device token that asked for it.
CREATE TABLE session_challenges (
  challenge_hash TEXT PRIMARY KEY,
  token_hash     TEXT NOT NULL REFERENCES device_tokens(token_hash) ON DELETE CASCADE,
  expires_at     INTEGER NOT NULL
);
CREATE INDEX session_challenges_by_token_hash ON session_challenges(token_hash);

-- Each session a device token started. Starting one ends the others, which stay a day so a request on an ended one is
-- told so (`SESSION_ENDED_ERROR`) rather than signed out. Revoking the device token deletes them all.
CREATE TABLE machine_sessions (
  session_hash TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL REFERENCES device_tokens(token_hash) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  ended_at     INTEGER
);
CREATE INDEX machine_sessions_by_token_hash ON machine_sessions(token_hash);
