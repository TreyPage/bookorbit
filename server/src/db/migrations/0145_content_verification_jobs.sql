CREATE TABLE IF NOT EXISTS content_verification_jobs (
  file_id integer PRIMARY KEY CONSTRAINT content_verification_jobs_file_id_book_files_id_fk REFERENCES book_files(id) ON DELETE CASCADE,
  identity jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','match','mismatch','inconclusive','failed','cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  claim_token uuid,
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_error text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS content_verification_jobs_ready_idx ON content_verification_jobs(status, available_at, created_at);
