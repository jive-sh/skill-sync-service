-- The latest commit on the default branch of the git repository daemons sync skills through (`SKILLS_REPOSITORY`), as
-- the daemons last saw it: each daemon reports the head it fetched or pushed, and the row moves only from the commit the
-- daemon read here (`skills-repository.ts`). One row per repository, so naming another repository never reports this
-- one's commit. `reported_at` is when the row moved (milliseconds); `reported_by_key` is the machine that moved it.
CREATE TABLE skills_repository_heads (
  repository      TEXT PRIMARY KEY,
  sha             TEXT NOT NULL,
  reported_at     INTEGER NOT NULL,
  reported_by_key TEXT NOT NULL
);
