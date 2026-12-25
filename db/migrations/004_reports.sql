-- What the workflows cannot read from the environment, written at every start by
-- scripts/n8n/settings.cjs. No secret is kept here, and the reset leaves it alone.
CREATE TABLE app_settings (
  key text PRIMARY KEY,
  value text NOT NULL
);

-- One row per UTC day of the nightly report: the insert of a day claims it, so it is sent once.
CREATE TABLE daily_reports (
  day date PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  result text NOT NULL DEFAULT 'pending' CHECK (result IN ('pending', 'ok', 'error')),
  failed_step text NOT NULL DEFAULT '',
  inquiries integer,
  duration_ms integer
);
