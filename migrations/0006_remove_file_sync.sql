-- Skill files sync through the GitHub repository the deployment names (`skills_repository_heads`, migration 0005), and
-- this service holds none: the file routes answer 410 (`retiredFileRoute` in src/skills-repository.ts).
--
-- `files` was the file index, `synced_skills` the service's list of synced skills, and `skills.files` each folder's file
-- paths and SHA-256 hashes for the dashboard. `skills` keeps each folder's skill names. The R2 bucket that held the files'
-- bytes is no longer bound to the Worker; deleting it is a step of its own, outside every deploy.
DROP TABLE files;
DROP TABLE synced_skills;
ALTER TABLE skills DROP COLUMN files;
