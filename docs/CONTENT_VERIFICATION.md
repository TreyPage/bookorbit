# Content verification operations

Content verification extracts bibliographic identity independently of expected metadata, then compares the extracted title and author to the expected identity. A match requires both title and author; a low-confidence result is inconclusive. Audio sampling begins at 0 seconds and can extend to 120 seconds on the first part. Up to three distributed multipart openings are checked separately; this does not verify every audio track.

## Configuration

Existing CONTENT_VERIFICATION_AI_* and CONTENT_VERIFICATION_STT_* settings continue to work. Set CONTENT_VERIFICATION_IMPORT_POLICY to:
- metadata (default): retain existing request and Book Dock metadata checks; AI verification remains manual/scheduled.
- advisory: also check actual staged content before automatic import. Clear AI mismatches are held; inconclusive or unavailable AI does not block filing.
- required: automatic import requires a verified content match; mismatches, inconclusive results, unsupported formats and provider failures are held.

The existing request verification enabled toggle still controls its automatic checking. Manually approved imports remain an explicit override. Files held for review stay in Book Dock; AI never discards them. Staged results are keyed by the complete file bytes, expected identity and provider settings. Transcripts are cached for reuse across import and rechecks. These caches contain book excerpts; use trusted local providers and protect database backups.

## Background API

The existing /maintenance/content-verification/background/status and /run routes remain compatible. Status includes queued, processing and paused in addition to prior counters. POST /background/pause, /resume, /cancel and /retry are restricted to library managers. Pause/cancel stop admission of new jobs, not a currently running provider call. Retry resets failed and cancelled jobs. A lease interrupted for 30 minutes becomes eligible for recovery. Jobs are retried after one and five minutes; three failures are terminal until explicit retry or an identity change. Verification history archives previous result and review snapshots.

GET /book-dock/files/:id/verify-content returns the saved result for the current staged identity, or null when stale. POST on the same path verifies or reuses a matching result.
