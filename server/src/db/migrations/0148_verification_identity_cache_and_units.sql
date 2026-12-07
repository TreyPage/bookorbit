ALTER TABLE book_content_verifications ADD COLUMN IF NOT EXISTS unit_fingerprint text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS content_verification_identity_cache (
  cache_key text PRIMARY KEY,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
