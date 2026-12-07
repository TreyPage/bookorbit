CREATE TABLE IF NOT EXISTS book_content_verification_history (
  id bigserial PRIMARY KEY,
  book_file_id integer NOT NULL,
  snapshot jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS book_content_verification_history_file_idx ON book_content_verification_history (book_file_id, recorded_at DESC);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION archive_book_content_verification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD IS DISTINCT FROM NEW THEN
    INSERT INTO book_content_verification_history (book_file_id, snapshot) VALUES (OLD.book_file_id, to_jsonb(OLD));
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER archive_book_content_verification_trigger BEFORE UPDATE ON book_content_verifications FOR EACH ROW EXECUTE FUNCTION archive_book_content_verification();
