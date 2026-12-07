CREATE TABLE IF NOT EXISTS content_verification_staged_results (
  dock_file_id integer PRIMARY KEY,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
