CREATE TABLE IF NOT EXISTS content_verification_transcripts (
  cache_key text PRIMARY KEY,
  transcript text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
