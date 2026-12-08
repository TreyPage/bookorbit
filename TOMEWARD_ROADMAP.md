# TomeWard — Autonomous Server Roadmap

## Objective
Request Ebook, Audiobook or Both; automatically acquire, verify, repair, organize and import the correct content. The next normal user interaction should be reading or listening.

## Development rules
- Repository: TreyPage/tomeward; PRs target main.
- Extend existing services, preserve production migrations and working features.
- Never permanently delete content without explicit user approval.
- Prefer deterministic processing; use AI for ambiguous evidence.
- Preserve locked metadata, book IDs, history and bookmarks; transfer positions only across compatible editions.
- Include regression tests, type checks and CI validation.
- Complete independent work before waiting for merges; update this document after each PR.
- Only mark tasks complete after implementation and validation. Existing foundations are not proof of end-to-end behavior.

## Phase 0 — Audit
- [x] 0.1a Repository tree and core service audit.
- [x] 0.2a Gap analysis and consolidation plan.
- [x] 0.1b Inspect verification API/UI, targeted test coverage, migration journal and baseline CI.
- [ ] Validate the Phase 0 change in CI (local checkout unavailable).
- [x] 0.2b Shared typed staged verification decision merged in PR #146.

### Audit snapshot — 2026-12-08
Baseline main: 351fa19dc9f2438c0b0e687e6d2b85d107be0187. No open PRs at inspection. Source inspection only; tests and production behavior not verified.

| Existing component | Finding / decision |
|---|---|
| book-request/fulfillment/request-automation.service.ts | Periodic search, retry, configurable cadence/backoff and max age already exist. Extend, do not duplicate. |
| book-request/fulfillment/request-watchdog.service.ts | Restart recovery, stalled downloads, stranded searches and stuck imports already handled in part. Extend reconciliation. |
| book-request/fulfillment/request-verification.service.ts (118–190) | Metadata score failure holds before AI inspection; verification disabled bypasses checks; explicit review holds are intentional. High-confidence AI mismatch can trigger preserved staging and retry under configured conditions; other holds require review. |
| maintenance/content-verification/content-verification.service.ts (589–625) | Metadata, advisory and required policies exist; default fallback is metadata. Required provider failures produce manual review holds. Replace string-only decisions with typed outcomes and recoverable retries. |
| Same service (743–795) | Multipart sampling first/middle/last with adaptive extra parts; single-file sampling concentrated in first 90 seconds. Add duration-aware sampling and independent mismatch confirmation. |
| maintenance/content-verification/content-verification-ai.service.ts (151–261) | Evidence grounding, numeric/date title normalization and author comparisons already exist. Reuse and regression-test, including 11/22/63. |
| book-dock/book-dock-finalize.service.ts (1098–1191) | Generic auto-finalize and request-managed ownership are deliberately separate. Preserve ownership and unify verification outcomes; avoid competing imports. |
| maintenance/metadata-health/metadata-health.service.ts | Lists evidence and provider suggestions with confidence/staleness checks; no autonomous apply in inspected service. Add safe reconciliation. |
| chapter-health/chapter-lookup.worker.ts | Persistent queue, claims, restart recovery, rate limits and retry delays exist. Reuse worker for eligible automatic jobs. |
| maintenance/library-integrity.service.ts | Filesystem anomaly scans, duplicate detection, cleanup and series merging exist. Automate reversible repairs, never permanent deletion. |
| maintenance/content-verification/content-verification-scheduler.service.ts | Persistent batch scheduling, pause/resume/cancel/retry and integrity batches exist. Connect results to repair workflows. |
| Database | Paired requests, automation controls, verification results/review/history, jobs, transcript and staged/identity caches already exist (migrations 0083, 0106, 0139, 0141–0149). Extend incrementally. |

Paths above are relative to server/src/modules unless specified. Confirm against current main before edits.

### Follow-up audit
Main 60d68b6af6b45b61fb63576cc69339f0e8da7324: roadmap merged, no open PRs at inspection. Previous runtime CI and image build succeeded; current documentation merge CI was running.
- Content verification API has scoped file actions, explicit edit/delete permissions and background controls. Legacy Library Integrity verification route redirects to AI Tools; AI Tools is canonical for verification and Metadata Health lives in Library Integrity. Do not create another view.
- Journal includes migrations through 0149; no schema changes needed for Phase 0. Actual migration execution remains a production-hardening test.
- Shared typed decision distinguishes skipped, match, mismatch, inconclusive, error and not_ready. Request verification consumes the decision directly; generic BookDock retains the compatibility hold-reason wrapper. Existing policy defaults and manual review behavior are unchanged.
- Targeted regression tests updated; local execution unavailable (GitHub checkout DNS blocked; Node 22 instead of required 24, pnpm absent). CI is required before completion.

## Phase 1 — Request automation
- In progress: required staged policy takes precedence over the request metadata verification toggle; inspect low-score imports before review. Metadata conflicts still hold pending safe correction.
- [ ] 1.1 Extend persistent fulfillment states and independent format tracking (paired request foundation exists).
- [ ] 1.2 Extend release scoring, matching, language/edition selection and rejected-release history (scoring foundation exists).
- [ ] 1.3 Extend retries/backoff and watchdog to verification/import failures; avoid redundant downloads. Bounded same-file retry merged (#148); watchdog recovery of ready managed imports and protection of active verification submitted.
- [ ] 1.4 Reconcile requests, download clients, BookDock and verified library availability.

## Phase 2 — Content verification
- [ ] 2.1 EPUB identity, integrity, language and completeness.
- [ ] 2.2 Audiobook duration-aware sampling, identity, integrity and completeness; reuse existing transcription and multipart sampling.
- [ ] 2.3 Shared deterministic normalization, grounded evidence and independent mismatch confirmation.
- [ ] 2.4 Typed verification outcomes, caching, retry/failover and stale-evidence protection; reuse existing services.

## Phase 3 — BookDock and import
- [ ] 3.1 Strict autonomous policy: positive verification before import/fulfillment; preserve explicit manual policy and existing installation settings.
- [ ] 3.2 Quarantine, rejection history and replacement requests; extend existing conditional retry.
- [ ] 3.3 Safe idempotent imports, metadata normalization and rollback; preserve ownership and data.

## Phase 4 — Self-healing library
- [ ] 4.1 Continuous verification and verified replacement of incorrect content.
- [ ] 4.2 Safe metadata, cover, author, series and edition reconciliation.
- [ ] 4.3 Duplicate detection and complementary format merge without data loss.
- [ ] 4.4 Chapter discovery/repair and ebook/audiobook alignment using existing worker.
- [ ] 4.5 Filesystem reconciliation, missing requested formats, orphan detection and organization.

## Phase 5 — Automation infrastructure
- [ ] 5.1 Coordinate existing services through shared contracts and orchestration; no parallel request engine.
- [ ] 5.2 Persistent jobs, scheduling, priorities, concurrency and restart recovery.
- [ ] 5.3 Provider health/failover, caching and resource limits.
- [ ] 5.4 Autonomy policies, audit trail, quarantine and rollback.

## Phase 6 — User experience
- [ ] 6.1 Unified Automation & Library Health dashboard.
- [ ] 6.2 Consolidated per-book health, verification results and repair history.
- [ ] 6.3 Actionable exceptions, completion notifications and mobile API compatibility.

## Phase 7 — Production hardening
- [ ] 7.1 End-to-end fulfillment and recovery tests.
- [ ] 7.2 Migration, concurrency, restart, failure and data preservation tests.
- [ ] 7.3 Performance, documentation and production readiness.

## Revised execution order
1. Finish remaining Phase 0 checks; establish typed verification contract.
2. Strict autonomous fulfillment policy (3.1 / 1.1).
3. Verification failure recovery (1.3 / 2.4): retry same staged file for provider errors; gather bounded additional evidence for inconclusive results.
4. Metadata mismatch recovery (1.2 / 2.3): inspect content before holding solely on metadata.
5. Stronger verification (2.1–2.3): duration-aware samples, evidence aggregation and independent mismatch confirmation.
6. Complete request reconciliation and safe import/quarantine (1.4 / 3.2–3.3).
7. Existing library self-healing (4.1–4.5).
8. Unified operations and production hardening (5–7).

## Required behavior and acceptance
Request → Search → Acquire → Verify → Process → Import → Fulfilled.
- Verify each requested format independently; never equate download completion with fulfillment.
- Recoverable download failures retry with backoff; avoid repeatedly selecting known bad releases.
- Confirmed mismatch: preserve/quarantine and acquire replacement. Provider failure is not evidence of mismatch.
- Inconclusive: gather more evidence, then retry or escalate only when genuinely unresolved.
- Existing library problem: verify and safely repair; distinguish wrong metadata from wrong file.
- Permanent deletion requires user approval. Preserve user data, locks and compatible progress.
- Jobs survive restarts; no infinite retry loops or duplicated processing.
- Notify users when content is ready or intervention is genuinely necessary.
- Test all of the above before claiming completion.

## Handoff
Inspect main, open PRs and CI; reconcile this document against code; fix failures; implement next incomplete work packages; open independently mergeable PRs; update status and blockers. Do not restart planning.

Current status: #148 merged; bounded staged verification recovery implemented. Watchdog coordination submitted. Next: CI validation, safe metadata mismatch correction and stronger evidence sampling. Existing service foundations do not count as completed roadmap packages until acceptance tests pass.
