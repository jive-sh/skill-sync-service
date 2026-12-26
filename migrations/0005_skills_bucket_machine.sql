-- The machine that changes made straight to the R2 bucket `jive-skills` are recorded under: the skill refinement workflow
-- writes there through Jive's object store, and the Queue consumer records each change in `files`.
--
-- `files.updated_by_key` references `machines(key)` and the file list joins on it, so each change needs a machine. This one
-- has no device token, so it never signs in, and the dashboard lists no computer for it. Its key can never be a Jive
-- machine key, which is "B" and 86 base64url characters (`isMachineKey` in @jive-sh/skill-sync), so no daemon can claim it.
INSERT INTO machines (key, id, created_at) VALUES ('bucket:jive-skills', 'skill-refinement', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
