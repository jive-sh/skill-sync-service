-- Existing rows and notices from older daemons have no recovery information.
ALTER TABLE folders ADD COLUMN recovery TEXT CHECK (recovery IN ('automatic', 'manual', 'unknown'));
