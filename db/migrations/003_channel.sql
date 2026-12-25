-- How an inquiry came in: through the website form or as an email. The rows from before this file
-- are form ones, and so is every insert that does not name the column.
ALTER TABLE intake_runs ADD COLUMN channel text NOT NULL DEFAULT 'form' CHECK (channel IN ('form','email'));
ALTER TABLE processed_events ADD COLUMN channel text NOT NULL DEFAULT 'form' CHECK (channel IN ('form','email'));
