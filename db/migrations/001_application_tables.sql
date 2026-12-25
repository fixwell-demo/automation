-- The application database: what the workflows record about themselves. Every personal value is
-- masked before it gets here.
-- An applied file is never edited: scripts/n8n/migrate.cjs refuses it. Add a new one instead.

-- One row per accepted event id, for the duplicate check.
CREATE TABLE processed_events (
  event_id text PRIMARY KEY,
  first_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE intake_runs (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  event_ref text NOT NULL,
  service_type text NOT NULL,
  urgency text NOT NULL,
  classification_source text NOT NULL,
  masked_name text NOT NULL,
  masked_email text NOT NULL,
  contact_ok boolean,
  deal_ok boolean,
  slack_ok boolean,
  forward_ok boolean,
  failed_steps text NOT NULL DEFAULT '',
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  result text NOT NULL CHECK (result IN ('ok', 'error'))
);

CREATE INDEX intake_runs_at_idx ON intake_runs (at DESC);

CREATE TABLE workflow_failures (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  workflow_name text NOT NULL,
  execution_id text NOT NULL,
  last_node text NOT NULL,
  message text NOT NULL
);

CREATE INDEX workflow_failures_at_idx ON workflow_failures (at DESC);
