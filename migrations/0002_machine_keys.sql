-- Machines are named by key, and the key's ID is their only name.
--
-- Every table that stored a machine stored the name its daemon sent (`alex`), and `machines` held a separate display
-- name (`Panda`). From here each machine has a key, the public half of an Ed25519 key its daemon made, and every table
-- stores that key, referencing `machines`, which maps it to the machine's ID. An ID is renamed in `machines` alone.
--
-- Keys exist only on the machines, so this migration cannot know them. Each machine known by name gets the key
-- `legacy:<name>` until its daemon, still holding its old token, proves its real key (`POST /cli/machine-key`); that
-- one UPDATE of `machines.key` then moves every row, through ON UPDATE CASCADE.
--
-- D1 enforces foreign keys and runs a migration in a transaction; deferring them lets tables be rebuilt in any order.
PRAGMA defer_foreign_keys = true;

ALTER TABLE machines RENAME TO machine_names_before_keys;

-- Each machine: its key, and its ID, the only name it has. The CHECK is `isMachineId` in @jive-sh/skill-sync.
CREATE TABLE machines (
  key        TEXT PRIMARY KEY,
  id         TEXT NOT NULL UNIQUE CHECK (
               length(id) BETWEEN 1 AND 63 AND id NOT GLOB '*[^a-z0-9-]*'
               AND id NOT GLOB '-*' AND id NOT GLOB '*-' AND instr(id, '--') = 0),
  created_at INTEGER NOT NULL
);

-- Every machine name anywhere, with the dashboard name it had, if any. One INSERT per table: D1 allows at most five
-- terms in a compound SELECT (https://developers.cloudflare.com/d1/platform/limits/).
CREATE TABLE machine_names_to_migrate (name TEXT PRIMARY KEY, shown TEXT);
INSERT OR IGNORE INTO machine_names_to_migrate (name) SELECT machine FROM device_tokens;
INSERT OR IGNORE INTO machine_names_to_migrate (name) SELECT machine FROM folders;
INSERT OR IGNORE INTO machine_names_to_migrate (name) SELECT machine FROM skills;
INSERT OR IGNORE INTO machine_names_to_migrate (name) SELECT machine FROM account_readings;
INSERT OR IGNORE INTO machine_names_to_migrate (name) SELECT machine FROM session_first_reports;
INSERT OR IGNORE INTO machine_names_to_migrate (name) SELECT machine FROM machine_refinements;
INSERT OR IGNORE INTO machine_names_to_migrate (name) SELECT updated_by FROM files;
INSERT OR IGNORE INTO machine_names_to_migrate (name) SELECT machine FROM machine_names_before_keys;
INSERT OR IGNORE INTO machine_names_to_migrate (name)
  SELECT json_extract(binding.value, '$.machine') FROM mcp_clients, json_each(mcp_clients.bindings) AS binding;
DELETE FROM machine_names_to_migrate WHERE name IS NULL;
UPDATE machine_names_to_migrate
  SET shown = (SELECT replace(lower(trim(old.name)), ' ', '-') FROM machine_names_before_keys AS old WHERE old.machine = machine_names_to_migrate.name);

-- Each machine's ID: the name the dashboard showed, made an ID (`Panda` becomes `panda`); else its old name; else
-- `machine-<n>`. OR IGNORE skips a candidate that is invalid (the CHECK) or already some machine's (UNIQUE).
INSERT OR IGNORE INTO machines (key, id, created_at)
  SELECT 'legacy:' || name, shown, 0 FROM machine_names_to_migrate WHERE shown IS NOT NULL ORDER BY name;
INSERT OR IGNORE INTO machines (key, id, created_at)
  SELECT 'legacy:' || name, name, 0 FROM machine_names_to_migrate ORDER BY name;
INSERT OR IGNORE INTO machines (key, id, created_at)
  SELECT 'legacy:' || name, 'machine-' || rowid, 0 FROM machine_names_to_migrate ORDER BY name;

CREATE TABLE device_tokens_keyed (
  token_hash  TEXT PRIMARY KEY,
  machine_key TEXT NOT NULL REFERENCES machines(key) ON UPDATE CASCADE,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER
);
INSERT INTO device_tokens_keyed SELECT token_hash, 'legacy:' || machine, created_at, last_seen FROM device_tokens;
DROP TABLE device_tokens;
ALTER TABLE device_tokens_keyed RENAME TO device_tokens;
CREATE INDEX device_tokens_by_machine_key ON device_tokens(machine_key);

CREATE TABLE folders_keyed (
  machine_key      TEXT NOT NULL REFERENCES machines(key) ON UPDATE CASCADE,
  path             TEXT NOT NULL,
  enabled          INTEGER NOT NULL DEFAULT 0,
  detected_at      INTEGER NOT NULL,
  state            TEXT NOT NULL DEFAULT 'idle',
  detail           TEXT,
  last_activity_at INTEGER,
  last_activity    TEXT,
  PRIMARY KEY (machine_key, path)
);
INSERT INTO folders_keyed
  SELECT 'legacy:' || machine, path, enabled, detected_at, state, detail, last_activity_at, last_activity FROM folders;
DROP TABLE folders;
ALTER TABLE folders_keyed RENAME TO folders;

CREATE TABLE skills_keyed (
  machine_key TEXT NOT NULL REFERENCES machines(key) ON UPDATE CASCADE,
  folder      TEXT NOT NULL,
  skill       TEXT NOT NULL,
  files       TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (machine_key, folder, skill)
);
INSERT INTO skills_keyed SELECT 'legacy:' || machine, folder, skill, files FROM skills;
DROP TABLE skills;
ALTER TABLE skills_keyed RENAME TO skills;

CREATE TABLE account_readings_keyed (
  machine_key TEXT NOT NULL REFERENCES machines(key) ON UPDATE CASCADE,
  home        TEXT NOT NULL,
  usage       TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (machine_key, home)
);
INSERT INTO account_readings_keyed SELECT 'legacy:' || machine, home, usage, reported_at FROM account_readings;
DROP TABLE account_readings;
ALTER TABLE account_readings_keyed RENAME TO account_readings;

CREATE TABLE session_first_reports_keyed (
  tool        TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  machine_key TEXT NOT NULL REFERENCES machines(key) ON UPDATE CASCADE,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (tool, session_id)
);
INSERT INTO session_first_reports_keyed SELECT tool, session_id, 'legacy:' || machine, reported_at FROM session_first_reports;
DROP TABLE session_first_reports;
ALTER TABLE session_first_reports_keyed RENAME TO session_first_reports;
CREATE INDEX session_first_reports_by_reported_at ON session_first_reports(reported_at);
CREATE INDEX session_first_reports_by_machine_key ON session_first_reports(machine_key);

CREATE TABLE machine_refinements_keyed (
  machine_key TEXT PRIMARY KEY REFERENCES machines(key) ON UPDATE CASCADE,
  refinement  TEXT NOT NULL,
  reported_at INTEGER NOT NULL
);
INSERT INTO machine_refinements_keyed SELECT 'legacy:' || machine, refinement, reported_at FROM machine_refinements;
DROP TABLE machine_refinements;
ALTER TABLE machine_refinements_keyed RENAME TO machine_refinements;

-- `updated_by_key` is the machine the version held came from.
CREATE TABLE files_keyed (
  path           TEXT PRIMARY KEY,
  hash           TEXT,
  seq            INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  updated_by_key TEXT NOT NULL REFERENCES machines(key) ON UPDATE CASCADE,
  edited_at      INTEGER NOT NULL DEFAULT 0
);
INSERT INTO files_keyed SELECT path, hash, seq, updated_at, 'legacy:' || updated_by, edited_at FROM files;
DROP TABLE files;
ALTER TABLE files_keyed RENAME TO files;
CREATE INDEX files_by_seq ON files(seq);
CREATE INDEX files_by_updated_by_key ON files(updated_by_key);

-- Open sign-ins are minutes long; ones open now were opened by daemons that predate keys, which are refused anyway.
-- `machine_key` may not be in `machines` yet: a new machine is added when its sign-in is claimed, under `machine_id`.
DROP TABLE sign_in_requests;
CREATE TABLE sign_in_requests (
  request_id  TEXT PRIMARY KEY,
  claim_hash  TEXT NOT NULL UNIQUE,
  machine_key TEXT NOT NULL,
  machine_id  TEXT NOT NULL,
  approved_at INTEGER,
  expires_at  INTEGER NOT NULL
);

-- Each MCP client's workflows, by machine key and workflow slug, each pinned to the device sign-in that advertised it.
-- The old JSON `bindings` held `{ id: "<machine>-<slug>", machine, deviceHash }`.
CREATE TABLE mcp_client_workflows (
  client_id   TEXT NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
  machine_key TEXT NOT NULL REFERENCES machines(key) ON UPDATE CASCADE,
  workflow    TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  PRIMARY KEY (client_id, machine_key, workflow)
);
CREATE INDEX mcp_client_workflows_by_machine_key ON mcp_client_workflows(machine_key);
INSERT OR IGNORE INTO mcp_client_workflows
  SELECT mcp_clients.id, 'legacy:' || json_extract(binding.value, '$.machine'),
         substr(json_extract(binding.value, '$.id'), length(json_extract(binding.value, '$.machine')) + 2),
         json_extract(binding.value, '$.deviceHash')
  FROM mcp_clients, json_each(mcp_clients.bindings) AS binding
  WHERE substr(json_extract(binding.value, '$.id'), 1, length(json_extract(binding.value, '$.machine')) + 1)
        = json_extract(binding.value, '$.machine') || '-';
ALTER TABLE mcp_clients DROP COLUMN bindings;

DROP TABLE machine_names_to_migrate;
DROP TABLE machine_names_before_keys;
