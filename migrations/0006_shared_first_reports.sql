-- Whether a machine other than the first reporter reported the session too (`shared`, 1 if so). Who reported a session
-- first decides only where a session on several machines counts (`groupAccounts` in src/usage.ts), so dashboards read
-- the first reports of shared sessions alone (`SHARED_FIRST_REPORTS` in src/account-readings.ts), through the index,
-- instead of every session of the last 45 days. A report marks a session shared as a second machine first sends it.
--
-- Sessions already on several machines are marked from what each machine last reported (`account_readings`): its
-- sessions, one row per machine that holds each, in a table of their own for the lookup, dropped at the end. A reading
-- with no list of sessions (a daemon before 0.7.0 sent counts) has nothing to mark.
ALTER TABLE session_first_reports ADD COLUMN shared INTEGER NOT NULL DEFAULT 0;
CREATE INDEX session_first_reports_by_shared ON session_first_reports(shared);

CREATE TABLE session_reporters_to_migrate (
  tool        TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  machine_key TEXT NOT NULL,
  PRIMARY KEY (tool, session_id, machine_key)
);
INSERT OR IGNORE INTO session_reporters_to_migrate (tool, session_id, machine_key)
  SELECT json_extract(reading.usage, '$.tool'), json_extract(session.value, '$.id'), reading.machine_key
  FROM account_readings AS reading, json_each(reading.usage, '$.local.sessions') AS session
  WHERE json_type(reading.usage, '$.local.sessions') = 'array' AND json_type(session.value, '$.id') = 'text';
UPDATE session_first_reports SET shared = 1
  WHERE EXISTS (
    SELECT 1 FROM session_reporters_to_migrate AS reporter
    WHERE reporter.tool = session_first_reports.tool
      AND reporter.session_id = session_first_reports.session_id
      AND reporter.machine_key <> session_first_reports.machine_key
  );
DROP TABLE session_reporters_to_migrate;
