CREATE OR REPLACE FUNCTION archive_content_verification_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO book_content_verification_history (book_file_id, snapshot)
    VALUES (NEW.file_id, jsonb_build_object('kind', 'job', 'job', to_jsonb(NEW)));
  ELSIF OLD.status IS DISTINCT FROM NEW.status OR OLD.attempts IS DISTINCT FROM NEW.attempts
    OR OLD.identity IS DISTINCT FROM NEW.identity OR OLD.last_error IS DISTINCT FROM NEW.last_error THEN
    INSERT INTO book_content_verification_history (book_file_id, snapshot)
    VALUES (NEW.file_id, jsonb_build_object('kind', 'job', 'job', to_jsonb(NEW)));
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER archive_content_verification_job_trigger AFTER INSERT OR UPDATE ON content_verification_jobs FOR EACH ROW EXECUTE FUNCTION archive_content_verification_job();
