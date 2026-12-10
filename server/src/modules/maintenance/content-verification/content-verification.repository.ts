import { Inject, Injectable } from '@nestjs/common';
import { dirname, extname } from 'node:path';
import { and, asc, count, eq, gt, ilike, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { ContentFilterRules } from '@bookorbit/types';
import { buildContentFilterClauses } from '../../../common/utils/content-filter-sql.utils';
import { DB } from '../../../db';
import * as schema from '../../../db/schema';
import { authors, bookAuthors, bookContentVerifications, bookFiles, bookMetadata, books, libraries, libraryFolders } from '../../../db/schema';
import { selectPrimaryFileKeepingCurrent } from '../../../common/utils/primary-file-selection.utils';

type Db = NodePgDatabase<typeof schema>;
export type MetadataHealthIssue =
  'missingTitle' | 'missingAuthor' | 'missingDescription' | 'missingSeriesPosition' | 'identityConflict' | 'staleVerification';

@Injectable()
export class ContentVerificationRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  async verificationHistory(fileId: number) {
    const result = await this.db.execute<{ snapshot: unknown; recorded_at: Date }>(sql`
      select snapshot, recorded_at from book_content_verification_history
      where book_file_id = ${fileId} order by recorded_at desc, id desc limit 100
    `);
    return result.rows.map((row) => ({ snapshot: row.snapshot, recordedAt: row.recorded_at }));
  }

  async renewJob(job: { file_id: number; claim_token: string }): Promise<void> {
    await this.db.execute(sql`
      update content_verification_jobs set updated_at = now()
      where file_id = ${job.file_id} and status = 'processing' and claim_token = ${job.claim_token}::uuid
    `);
  }

  async readStagedResult<T>(id: number, fingerprint: string): Promise<T | null> {
    const result = await this.db.execute<{ result: T }>(
      sql`select result from content_verification_staged_results where dock_file_id = ${id} and fingerprint = ${fingerprint}`,
    );
    return result.rows[0]?.result ?? null;
  }

  async saveStagedResult(id: number, fingerprint: string, result: unknown): Promise<void> {
    await this.db.execute(sql`insert into content_verification_staged_results (dock_file_id, fingerprint, result)
      values (${id}, ${fingerprint}, ${JSON.stringify(result)}::jsonb)
      on conflict (dock_file_id) do update set fingerprint = excluded.fingerprint, result = excluded.result, updated_at = now()`);
  }

  async readTranscript(key: string): Promise<string | null> {
    const result = await this.db.execute<{ transcript: string }>(
      sql`select transcript from content_verification_transcripts where cache_key = ${key}`,
    );
    return result.rows[0]?.transcript ?? null;
  }

  async cacheTranscript(key: string, transcript: string): Promise<void> {
    await this.db.execute(sql`insert into content_verification_transcripts (cache_key, transcript)
      values (${key}, ${transcript}) on conflict (cache_key) do nothing`);
  }

  async listAudioParts(bookId: number) {
    return this.db
      .select({ path: bookFiles.absolutePath, format: bookFiles.format, sortOrder: bookFiles.sortOrder })
      .from(bookFiles)
      .where(
        and(
          eq(bookFiles.bookId, bookId),
          eq(bookFiles.role, 'content'),
          inArray(sql<string>`lower(${bookFiles.format})`, ['m4b', 'm4a', 'mp3', 'aac', 'flac', 'ogg', 'opus', 'wav']),
        ),
      )
      .orderBy(asc(bookFiles.sortOrder), asc(bookFiles.id));
  }

  private unitIdentity() {
    return sql<string>`case
      when lower(${bookFiles.format}) in ('m4b','m4a','mp3','aac','flac','ogg','opus','wav')
        and coalesce(${bookFiles.sortOrder}, 0) = 0 then (
          select coalesce(jsonb_agg(jsonb_build_array(part.id, part.file_hash, part.size_bytes, part.sort_order)
            order by part.sort_order nulls last, part.id), '[]'::jsonb)::text
          from book_files part where part.book_id = ${books.id} and part.role = 'content'
            and lower(part.format) in ('m4b','m4a','mp3','aac','flac','ogg','opus','wav')
        )
      else jsonb_build_array(${bookFiles.id}, ${bookFiles.fileHash}, ${bookFiles.sizeBytes})::text end`;
  }

  async readIdentity<T>(key: string): Promise<T | null> {
    const result = await this.db.execute<{ result: T }>(sql`
      select result from content_verification_identity_cache
      where cache_key = ${key} and created_at > now() - interval '7 days'
    `);
    return result.rows[0]?.result ?? null;
  }

  async cacheIdentity(key: string, result: unknown): Promise<void> {
    await this.db.execute(sql`
      insert into content_verification_identity_cache (cache_key, result)
      values (${key}, ${JSON.stringify(result)}::jsonb)
      on conflict (cache_key) do update set result = excluded.result, created_at = now()
    `);
  }

  private staleIdentity() {
    return sql<boolean>`(
      ${bookContentVerifications.fileHash} is distinct from ${bookFiles.fileHash}
      or ${bookContentVerifications.unitFingerprint} is distinct from ${this.unitIdentity()}
      or ${bookContentVerifications.expectedTitle} is distinct from btrim(${bookMetadata.title})
      or ${bookContentVerifications.expectedAuthors} is distinct from coalesce((
        select jsonb_agg(a.name order by ba.display_order)
        from book_authors ba join authors a on a.id = ba.author_id
        where ba.book_id = ${books.id}
      ), '[]'::jsonb)
    )`;
  }

  private metadataHealthFlags() {
    const identityConflict = sql<boolean>`exists (
      select 1 from book_files join book_content_verifications on book_content_verifications.book_file_id = book_files.id
      where book_files.book_id = ${books.id} and book_content_verifications.status = 'mismatch'
        and book_content_verifications.review_status is distinct from 'false_positive'
        and not ${this.staleIdentity()}
    )`;
    const staleVerification = sql<boolean>`exists (
      select 1 from book_files join book_content_verifications on book_content_verifications.book_file_id = book_files.id
      where book_files.book_id = ${books.id} and ${this.staleIdentity()}
    )`;
    return {
      missingTitle: sql<boolean>`coalesce(btrim(${bookMetadata.title}), '') = ''`,
      missingAuthor: sql<boolean>`not exists (select 1 from book_authors where book_authors.book_id = ${books.id})`,
      missingDescription: sql<boolean>`coalesce(btrim(${bookMetadata.description}), '') = ''`,
      missingSeriesPosition: sql<boolean>`exists (
        select 1 from book_series_memberships where book_series_memberships.book_id = ${books.id}
          and book_series_memberships.series_index is null
      )`,
      identityConflict,
      staleVerification,
    };
  }

  async listMetadataHealth(libraryIds: number[], offset: number, limit: number, issue: MetadataHealthIssue | 'all' | 'priority', filters?: ContentFilterRules) {
    if (!libraryIds.length) return { items: [], total: 0 };
    const flags = this.metadataHealthFlags();
    const where = and(
      inArray(books.libraryId, libraryIds),
      eq(books.status, 'present'),
      ...(filters ? buildContentFilterClauses(filters, this.db) : []),
      issue === 'all' ? or(...Object.values(flags)) : issue === 'priority' ? or(flags.missingTitle, flags.missingAuthor, flags.identityConflict, flags.staleVerification) : flags[issue],
    );
    const [total] = await this.db.select({ total: count() }).from(books).leftJoin(bookMetadata, eq(bookMetadata.bookId, books.id)).where(where);
    const items = await this.db
      .select({
        bookId: books.id,
        libraryId: books.libraryId,
        title: bookMetadata.title,
        authors: sql<string[]>`coalesce((select array_agg(a.name order by ba.display_order)
        from book_authors ba join authors a on a.id = ba.author_id where ba.book_id = ${books.id}), ARRAY[]::text[])`,
        lockedFields: bookMetadata.lockedFields,
        ...flags,
      })
      .from(books)
      .leftJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .where(where)
      .orderBy(asc(books.id))
      .offset(offset)
      .limit(limit);
    return { items, total: total?.total ?? 0 };
  }

  async listBookIdentityEvidence(bookId: number, libraryIds: number[], filters?: ContentFilterRules) {
    if (!libraryIds.length) return [];
    return this.db
      .select({
        fileId: bookFiles.id,
        format: bookFiles.format,
        source: bookContentVerifications.source,
        explanation: bookContentVerifications.explanation,
        evidence: bookContentVerifications.evidence,
        status: bookContentVerifications.status,
        detectedTitle: bookContentVerifications.detectedTitle,
        detectedAuthor: bookContentVerifications.detectedAuthor,
        confidence: bookContentVerifications.confidence,
        reviewStatus: bookContentVerifications.reviewStatus,
        stale: this.staleIdentity(),
      })
      .from(bookFiles)
      .innerJoin(books, eq(books.id, bookFiles.bookId))
      .innerJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .innerJoin(bookContentVerifications, eq(bookContentVerifications.bookFileId, bookFiles.id))
      .where(
        and(
          eq(books.id, bookId),
          inArray(books.libraryId, libraryIds),
          eq(books.status, 'present'),
          eq(bookFiles.role, 'content'),
          ...(filters ? buildContentFilterClauses(filters, this.db) : []),
        ),
      )
      .orderBy(asc(bookFiles.id))
      .limit(100);
  }

  async findIdentityMatches(bookId: number, title: string, author: string, libraryIds: number[], filters?: ContentFilterRules) {
    if (!libraryIds.length) return [];
    // Reuse indexed metadata and scoped, author-supported candidates. A title match alone is not identity.
    const titleScore = sql<number>`similarity(lower(public.bookorbit_unaccent(coalesce(${bookMetadata.title}, ''))),
      lower(public.bookorbit_unaccent(${title})))`;
    const authorMatch = sql<boolean>`exists (select 1 from book_authors ba join authors a on a.id = ba.author_id
      where ba.book_id = ${books.id} and similarity(lower(public.bookorbit_unaccent(a.name)),
      lower(public.bookorbit_unaccent(${author}))) >= 0.7)`;
    return this.db
      .select({
        bookId: books.id,
        title: bookMetadata.title,
        similarity: titleScore,
        authors: sql<string[]>`coalesce((select array_agg(a.name order by ba.display_order)
        from book_authors ba join authors a on a.id = ba.author_id where ba.book_id = ${books.id}), ARRAY[]::text[])`,
        formats: sql<string[]>`coalesce((select array_agg(distinct f.format::text)
        from book_files f where f.book_id = ${books.id} and f.role = 'content' and f.format is not null), ARRAY[]::text[])`,
      })
      .from(books)
      .innerJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .where(
        and(
          inArray(books.libraryId, libraryIds),
          eq(books.status, 'present'),
          ne(books.id, bookId),
          ...(filters ? buildContentFilterClauses(filters, this.db) : []),
          authorMatch,
          sql`${titleScore} >= 0.65`,
        ),
      )
      .orderBy(sql`${titleScore} desc`, asc(books.id))
      .limit(20);
  }

  async listCandidates(
    libraryIds: number[],
    offset: number,
    limit: number,
    filter: 'all' | 'needs_review' | 'reviewed' | 'mismatch' | 'verified' | 'unverified' | 'history' = 'all',
    filters?: ContentFilterRules,
  ) {
    if (libraryIds.length === 0) return { items: [], total: 0 };
    const supportedFormats = ['epub', 'm4b', 'm4a', 'mp3', 'aac', 'flac', 'ogg', 'opus', 'wav'];
    const where = and(
      inArray(books.libraryId, libraryIds),
      ...(filters ? buildContentFilterClauses(filters, this.db) : []),
      eq(books.status, 'present'),
      eq(bookFiles.role, 'content'),
      inArray(sql<string>`lower(${bookFiles.format})`, supportedFormats),
      filter === 'needs_review'
        ? or(
            and(
              inArray(bookContentVerifications.status, ['mismatch', 'inconclusive', 'error'] as const),
              or(isNull(bookContentVerifications.reviewStatus), eq(bookContentVerifications.reviewStatus, 'needs_recheck')),
            ),
            and(isNotNull(bookContentVerifications.id), this.staleIdentity()),
          )
        : filter === 'reviewed'
          ? inArray(bookContentVerifications.reviewStatus, ['confirmed_mismatch', 'false_positive'] as const)
          : filter === 'mismatch'
            ? eq(bookContentVerifications.status, 'mismatch')
            : filter === 'verified'
              ? and(
                  or(eq(bookContentVerifications.status, 'match'), eq(bookContentVerifications.reviewStatus, 'false_positive')),
                  sql`${bookContentVerifications.reviewStatus} is distinct from 'needs_recheck'`,
                  sql`${bookContentVerifications.reviewStatus} is distinct from 'confirmed_mismatch'`,
                  sql`not ${this.staleIdentity()}`,
                )
              : filter === 'unverified'
                ? isNull(bookContentVerifications.id)
                : filter === 'history'
                  ? isNotNull(bookContentVerifications.id)
                  : undefined,
    )!;

    const [countRow] = await this.db
      .select({ total: count() })
      .from(bookFiles)
      .innerJoin(books, eq(books.id, bookFiles.bookId))
      .leftJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .leftJoin(bookContentVerifications, eq(bookContentVerifications.bookFileId, bookFiles.id))
      .where(where);
    const items = await this.db
      .select({
        fileId: bookFiles.id,
        bookId: books.id,
        title: bookMetadata.title,
        format: bookFiles.format,
        fileHash: bookFiles.fileHash,
        status: bookContentVerifications.status,
        source: bookContentVerifications.source,
        detectedTitle: bookContentVerifications.detectedTitle,
        detectedAuthor: bookContentVerifications.detectedAuthor,
        confidence: bookContentVerifications.confidence,
        explanation: bookContentVerifications.explanation,
        evidence: bookContentVerifications.evidence,
        reviewStatus: bookContentVerifications.reviewStatus,
        reviewNote: bookContentVerifications.reviewNote,
        reviewedAt: bookContentVerifications.reviewedAt,
        reviewedBy: bookContentVerifications.reviewedBy,
        verifiedAt: bookContentVerifications.verifiedAt,
        stale: sql<boolean>`case when ${bookContentVerifications.id} is null then false else ${this.staleIdentity()} end`,
      })
      .from(bookFiles)
      .innerJoin(books, eq(books.id, bookFiles.bookId))
      .leftJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .leftJoin(bookContentVerifications, eq(bookContentVerifications.bookFileId, bookFiles.id))
      .where(where)
      .orderBy(asc(bookMetadata.title), asc(books.id), asc(bookFiles.id))
      .offset(offset)
      .limit(limit);

    return { items, total: countRow?.total ?? 0 };
  }

  private jobIdentity() {
    return sql`jsonb_build_array(${this.unitIdentity()}, btrim(${bookMetadata.title}), coalesce((
      select jsonb_agg(a.name order by ba.display_order) from book_authors ba join authors a on a.id = ba.author_id
      where ba.book_id = ${books.id}
    ), '[]'::jsonb))`;
  }

  async enqueueJobs(fileIds: number[], retryTerminal = false): Promise<void> {
    if (fileIds.length === 0) return;
    await this.db.execute(sql`
      insert into content_verification_jobs (file_id, identity)
      select ${bookFiles.id}, ${this.jobIdentity()} from ${bookFiles}
      join ${books} on ${books.id} = ${bookFiles.bookId}
      join ${bookMetadata} on ${bookMetadata.bookId} = ${books.id}
      where ${inArray(bookFiles.id, fileIds)}
      on conflict (file_id) do update set identity = excluded.identity, status = 'queued',
        attempts = 0, available_at = now(), updated_at = now(), last_error = null, claim_token = null
      where content_verification_jobs.status not in ('queued', 'processing')
        and (${retryTerminal} or content_verification_jobs.identity is distinct from excluded.identity or content_verification_jobs.status in ('match', 'mismatch', 'inconclusive'))
    `);
  }

  async enqueueAllVerificationJobs(includeAudiobooks: boolean): Promise<void> {
    await this.db.execute(sql`
      insert into content_verification_jobs (file_id, identity)
      select ${bookFiles.id}, ${this.jobIdentity()} from ${bookFiles}
      join ${books} on ${books.id} = ${bookFiles.bookId}
      join ${bookMetadata} on ${bookMetadata.bookId} = ${books.id}
      where ${books.status} = 'present' and ${bookFiles.role} = 'content'
        and btrim(${bookMetadata.title}) <> ''
        and (lower(${bookFiles.format}) = 'epub' or (
          ${includeAudiobooks} and lower(${bookFiles.format}) in ('m4b','m4a','mp3','aac','flac','ogg','opus','wav')
          and (${bookFiles.sortOrder} is null or ${bookFiles.sortOrder} = 0)
        ))
      on conflict (file_id) do update set identity = excluded.identity, status = 'queued',
        attempts = 0, available_at = now(), updated_at = now(), last_error = null, claim_token = null
      where content_verification_jobs.status not in ('queued', 'processing')
    `);
  }

  async recoverJobs(): Promise<void> {
    await this.db.execute(sql`
      update content_verification_jobs set status = case when attempts >= 3 then 'failed' else 'queued' end,
        updated_at = now(), claim_token = null, last_error = 'Interrupted verification'
      where status = 'processing' and updated_at < now() - interval '30 minutes'
    `);
  }

  async claimJob(includeAudio: boolean) {
    const result = await this.db.execute<{ file_id: number; attempts: number; claim_token: string }>(sql`
      update content_verification_jobs set status = 'processing', attempts = attempts + 1,
        updated_at = now(), claim_token = gen_random_uuid()
      where file_id = (
        select j.file_id from content_verification_jobs j join book_files f on f.id = j.file_id
        where j.status = 'queued' and j.available_at <= now()
          and (${includeAudio} or lower(f.format) = 'epub')
        order by j.created_at, j.file_id limit 1 for update of j skip locked
      ) returning file_id, attempts, claim_token
    `);
    return result.rows[0] ?? null;
  }

  async finishJob(
    job: { file_id: number; attempts: number; claim_token: string },
    outcome: 'match' | 'mismatch' | 'inconclusive' | 'error',
    error?: string,
  ) {
    const retry = outcome === 'error' && job.attempts < 3;
    const status = retry ? 'queued' : outcome === 'error' ? 'failed' : outcome;
    await this.db.execute(sql`
      update content_verification_jobs set status = ${status}, last_error = ${error ?? null},
        available_at = now() + (${retry ? (job.attempts === 1 ? 60 : 300) : 0} * interval '1 second'),
        updated_at = now(), claim_token = null
      where file_id = ${job.file_id} and status = 'processing' and claim_token = ${job.claim_token}::uuid
    `);
  }

  async jobCounts() {
    const result = await this.db.execute<{ status: string; total: number; last_run: Date | null }>(sql`
      select status, count(*)::int as total, max(updated_at) as last_run from content_verification_jobs group by status
    `);
    const counts = new Map(result.rows.map((r) => [r.status, Number(r.total)]));
    const latest = await this.db.execute<{ last_error: string }>(sql`
      select last_error from content_verification_jobs where status = 'failed' and last_error is not null order by updated_at desc limit 1
    `);
    const lastRunAt =
      result.rows
        .filter((r) => !['queued', 'cancelled'].includes(r.status))
        .map((r) => (r.last_run ? new Date(r.last_run).toISOString() : ''))
        .sort()
        .pop() || null;
    return {
      matches: counts.get('match') ?? 0,
      mismatches: counts.get('mismatch') ?? 0,
      inconclusive: counts.get('inconclusive') ?? 0,
      errors: counts.get('failed') ?? 0,
      queued: counts.get('queued') ?? 0,
      processing: counts.get('processing') ?? 0,
      lastRunAt,
      lastError: latest.rows[0]?.last_error ?? null,
    };
  }

  async cancelJobs() {
    await this.db.execute(sql`update content_verification_jobs set status = 'cancelled', updated_at = now() where status = 'queued'`);
  }

  async retryJobs() {
    await this.db.execute(
      sql`update content_verification_jobs set status = 'queued', attempts = 0, available_at = now(), updated_at = now(), last_error = null where status in ('failed', 'cancelled')`,
    );
  }

  private pendingWhere(afterFileId: number, includeAudiobooks: boolean) {
    const supportedFormats = includeAudiobooks ? ['epub', 'm4b', 'm4a', 'mp3', 'aac', 'flac', 'ogg', 'opus', 'wav'] : ['epub'];
    return and(
      gt(bookFiles.id, afterFileId),
      sql`not exists (select 1 from content_verification_jobs j where j.file_id = ${bookFiles.id}
            and (j.status in ('queued', 'processing') or (j.identity = ${this.jobIdentity()} and j.status in ('failed', 'cancelled'))))`,
      eq(books.status, 'present'),
      eq(bookFiles.role, 'content'),
      sql`btrim(${bookMetadata.title}) <> ''`,
      inArray(sql<string>`lower(${bookFiles.format})`, supportedFormats),
      // A multipart audiobook is one book: verify its first segment, not every track as a separate title.
      or(
        sql`lower(${bookFiles.format}) not in ('m4b', 'm4a', 'mp3', 'aac', 'flac', 'ogg', 'opus', 'wav')`,
        isNull(bookFiles.sortOrder),
        eq(bookFiles.sortOrder, 0),
      ),
      or(
        isNull(bookContentVerifications.id),
        this.staleIdentity(),
        eq(bookContentVerifications.reviewStatus, 'needs_recheck'),
        and(
          eq(bookContentVerifications.status, 'match'),
          isNull(bookContentVerifications.reviewStatus),
          sql`${bookContentVerifications.verifiedAt} < now() - interval '30 days'`,
        ),
      ),
    );
  }

  async countPendingCandidates(includeAudiobooks: boolean): Promise<number> {
    const [row] = await this.db
      .select({ total: count() })
      .from(bookFiles)
      .innerJoin(books, eq(books.id, bookFiles.bookId))
      .innerJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .leftJoin(bookContentVerifications, eq(bookContentVerifications.bookFileId, bookFiles.id))
      .where(this.pendingWhere(0, includeAudiobooks));
    return row?.total ?? 0;
  }

  async listPendingCandidates(afterFileId: number, limit: number, includeAudiobooks: boolean) {
    return this.db
      .select({ fileId: bookFiles.id, format: bookFiles.format })
      .from(bookFiles)
      .innerJoin(books, eq(books.id, bookFiles.bookId))
      .innerJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .leftJoin(bookContentVerifications, eq(bookContentVerifications.bookFileId, bookFiles.id))
      .where(this.pendingWhere(afterFileId, includeAudiobooks))
      .orderBy(asc(bookFiles.id))
      .limit(limit);
  }

  async listVerificationFileIdsForBooks(bookIds: number[], includeAudiobooks: boolean): Promise<number[]> {
    if (bookIds.length === 0) return [];
    const supportedFormats = includeAudiobooks ? ['epub', 'm4b', 'm4a', 'mp3', 'aac', 'flac', 'ogg', 'opus', 'wav'] : ['epub'];
    const rows = await this.db
      .select({ fileId: bookFiles.id })
      .from(bookFiles)
      .innerJoin(books, eq(books.id, bookFiles.bookId))
      .innerJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .leftJoin(bookContentVerifications, eq(bookContentVerifications.bookFileId, bookFiles.id))
      .where(
        and(
          inArray(books.id, bookIds),
          eq(books.status, 'present'),
          eq(bookFiles.role, 'content'),
          sql`btrim(${bookMetadata.title}) <> ''`,
          inArray(sql<string>`lower(${bookFiles.format})`, supportedFormats),
          // A multipart audiobook is one book: verify its first segment, not every track as a separate title.
          or(
            sql`lower(${bookFiles.format}) not in ('m4b', 'm4a', 'mp3', 'aac', 'flac', 'ogg', 'opus', 'wav')`,
            isNull(bookFiles.sortOrder),
            eq(bookFiles.sortOrder, 0),
          ),
          or(isNull(bookContentVerifications.id), this.staleIdentity()),
        ),
      )
      .orderBy(asc(bookFiles.id));
    return rows.map((row) => row.fileId);
  }

  async findFileForVerification(fileId: number, libraryIds: number[], filters?: ContentFilterRules) {
    if (libraryIds.length === 0) return null;
    const [file] = await this.db
      .select({
        fileId: bookFiles.id,
        bookId: books.id,
        libraryId: books.libraryId,
        absolutePath: bookFiles.absolutePath,
        fileHash: bookFiles.fileHash,
        unitFingerprint: this.unitIdentity(),
        format: bookFiles.format,
        title: bookMetadata.title,
      })
      .from(bookFiles)
      .innerJoin(books, eq(books.id, bookFiles.bookId))
      .leftJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .where(
        and(
          eq(bookFiles.id, fileId),
          eq(bookFiles.role, 'content'),
          eq(books.status, 'present'),
          inArray(books.libraryId, libraryIds),
          ...(filters ? buildContentFilterClauses(filters, this.db) : []),
        ),
      )
      .limit(1);
    if (!file) return null;

    const authorRows = await this.db
      .select({ name: authors.name })
      .from(bookAuthors)
      .innerJoin(authors, eq(authors.id, bookAuthors.authorId))
      .where(eq(bookAuthors.bookId, file.bookId))
      .orderBy(asc(bookAuthors.displayOrder));

    return { ...file, authors: authorRows.map((author) => author.name) };
  }

  async findResultForFile(fileId: number) {
    const [result] = await this.db.select().from(bookContentVerifications).where(eq(bookContentVerifications.bookFileId, fileId)).limit(1);
    return result ?? null;
  }

  async updateReview(
    fileId: number,
    review: {
      reviewStatus: 'confirmed_mismatch' | 'false_positive' | 'needs_recheck' | null;
      reviewNote: string | null;
      reviewedBy: number | null;
      reviewedAt: Date | null;
    },
  ) {
    const [result] = await this.db
      .update(bookContentVerifications)
      .set({ ...review, updatedAt: new Date() })
      .where(eq(bookContentVerifications.bookFileId, fileId))
      .returning();
    return result ?? null;
  }

  async recordVerificationAttempt(fileId: number, snapshot: Record<string, unknown>): Promise<void> {
    await this.db.execute(sql`
      insert into book_content_verification_history (book_file_id, snapshot)
      values (${fileId}, ${JSON.stringify(snapshot)}::jsonb)
    `);
  }

  async saveResult(input: typeof bookContentVerifications.$inferInsert) {
    const [result] = await this.db
      .insert(bookContentVerifications)
      .values(input)
      .onConflictDoUpdate({
        target: bookContentVerifications.bookFileId,
        set: {
          ...input,
          reviewStatus: null,
          reviewNote: null,
          reviewedBy: null,
          reviewedAt: null,
          verifiedAt: new Date(),
          updatedAt: new Date(),
        },
      })
      .returning();
    return result;
  }

  async findCorrectionContext(fileId: number, libraryIds: number[], targetBookId?: number, filters?: ContentFilterRules) {
    if (libraryIds.length === 0) return null;
    const [source] = await this.db
      .select({
        fileId: bookFiles.id,
        bookId: books.id,
        libraryId: books.libraryId,
        libraryFolderId: books.libraryFolderId,
        libraryFolderPath: libraryFolders.path,
        organizationMode: libraries.organizationMode,
        bookFolderPath: books.folderPath,
        absolutePath: bookFiles.absolutePath,
        relPath: bookFiles.relPath,
        format: bookFiles.format,
        role: bookFiles.role,
        sortOrder: bookFiles.sortOrder,
        fileHash: bookFiles.fileHash,
        title: bookMetadata.title,
        verificationStatus: bookContentVerifications.status,
        verificationStale: this.staleIdentity(),
        verificationFileHash: bookContentVerifications.fileHash,
        reviewStatus: bookContentVerifications.reviewStatus,
      })
      .from(bookFiles)
      .innerJoin(books, eq(books.id, bookFiles.bookId))
      .innerJoin(libraryFolders, eq(libraryFolders.id, books.libraryFolderId))
      .innerJoin(libraries, eq(libraries.id, books.libraryId))
      .leftJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .leftJoin(bookContentVerifications, eq(bookContentVerifications.bookFileId, bookFiles.id))
      .where(
        and(
          eq(bookFiles.id, fileId),
          eq(books.status, 'present'),
          inArray(books.libraryId, libraryIds),
          ...(filters ? buildContentFilterClauses(filters, this.db) : []),
        ),
      )
      .limit(1);
    if (!source) return null;

    const sourceFiles = await this.db
      .select({ id: bookFiles.id, format: bookFiles.format, absolutePath: bookFiles.absolutePath, role: bookFiles.role })
      .from(bookFiles)
      .where(eq(bookFiles.bookId, source.bookId));
    const contentFileCount = sourceFiles.filter((file) => file.role === 'content').length;
    const audioContentCount = sourceFiles.filter(
      (file) =>
        file.role === 'content' &&
        ['m4b', 'm4a', 'mp3', 'aac', 'flac', 'ogg', 'opus', 'wav'].includes((file.format || extname(file.absolutePath).slice(1)).toLowerCase()),
    ).length;

    let target: null | {
      bookId: number;
      libraryId: number;
      libraryFolderId: number;
      folderPath: string;
      destinationFolderPath: string;
      title: string | null;
    } = null;
    let targetFormatCount = 0;
    const sourceFormat = (source.format || extname(source.absolutePath).slice(1)).toLowerCase();
    if (targetBookId !== undefined) {
      const [targetRow] = await this.db
        .select({
          bookId: books.id,
          libraryId: books.libraryId,
          libraryFolderId: books.libraryFolderId,
          folderPath: books.folderPath,
          primaryFilePath: bookFiles.absolutePath,
          title: bookMetadata.title,
        })
        .from(books)
        .leftJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
        .leftJoin(bookFiles, eq(bookFiles.id, books.primaryFileId))
        .where(
          and(
            eq(books.id, targetBookId),
            eq(books.status, 'present'),
            inArray(books.libraryId, libraryIds),
            ...(filters ? buildContentFilterClauses(filters, this.db) : []),
          ),
        )
        .limit(1);
      if (targetRow) {
        target = {
          ...targetRow,
          destinationFolderPath: targetRow.folderPath === targetRow.primaryFilePath ? dirname(targetRow.folderPath) : targetRow.folderPath,
        };
        const matching = await this.db
          .select({ format: bookFiles.format, absolutePath: bookFiles.absolutePath })
          .from(bookFiles)
          .where(and(eq(bookFiles.bookId, targetBookId), eq(bookFiles.role, 'content')));
        targetFormatCount = matching.filter(
          (candidate) => (candidate.format || extname(candidate.absolutePath).slice(1)).toLowerCase() === sourceFormat,
        ).length;
      }
    }

    return { source, contentFileCount, audioContentCount, target, targetFormatCount };
  }

  async isBookFolderPathTaken(libraryId: number, folderPath: string): Promise<boolean> {
    const [existing] = await this.db
      .select({ id: books.id })
      .from(books)
      .where(and(eq(books.libraryId, libraryId), eq(books.folderPath, folderPath)))
      .limit(1);
    return Boolean(existing);
  }

  async findCorrectionTargets(fileId: number, libraryIds: number[], query: string, filters?: ContentFilterRules) {
    const context = await this.findCorrectionContext(fileId, libraryIds, undefined, filters);
    if (!context || context.source.reviewStatus !== 'confirmed_mismatch' || context.source.verificationStale) return null;
    const normalizedQuery = query.trim();
    return this.db
      .select({
        bookId: books.id,
        title: bookMetadata.title,
        authors: sql<string[]>`coalesce(array_agg(distinct ${authors.name}::text), ARRAY[]::text[])`,
      })
      .from(books)
      .innerJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .leftJoin(bookAuthors, eq(bookAuthors.bookId, books.id))
      .leftJoin(authors, eq(authors.id, bookAuthors.authorId))
      .where(
        and(
          eq(books.libraryId, context.source.libraryId),
          ...(filters ? buildContentFilterClauses(filters, this.db) : []),
          eq(books.libraryFolderId, context.source.libraryFolderId),
          eq(books.status, 'present'),
          ne(books.id, context.source.bookId),
          sql`not exists (
            select 1 from book_files correction_target_file
            where correction_target_file.book_id = ${books.id}
              and correction_target_file.role = 'content'
              and lower(coalesce(correction_target_file.format, regexp_replace(correction_target_file.absolute_path, '^.*[.]', ''))) = ${(context.source.format || extname(context.source.absolutePath).slice(1)).toLowerCase()}
          )`,
          normalizedQuery ? ilike(bookMetadata.title, `%${normalizedQuery}%`) : undefined,
        ),
      )
      .groupBy(books.id, bookMetadata.title)
      .orderBy(asc(bookMetadata.title), asc(books.id))
      .limit(20);
  }

  async findCorrectionFileLocation(fileId: number) {
    const [file] = await this.db
      .select({
        fileId: bookFiles.id,
        bookId: bookFiles.bookId,
        absolutePath: bookFiles.absolutePath,
      })
      .from(bookFiles)
      .where(eq(bookFiles.id, fileId))
      .limit(1);
    return file ?? null;
  }

  async applyFileCorrection(input: {
    fileId: number;
    sourceBookId: number;
    targetBookId?: number;
    targetType: 'existing_book' | 'new_book';
    destinationPath: string;
    destinationFolderPath: string;
    targetBookFolderPath?: string;
    destinationRelPath: string;
    sourcePath: string;
    sourceHash: string;
    format: string;
    reviewedBy: number;
    fileStats: { ino: bigint; sizeBytes: number; mtime: Date };
    title?: string;
    author?: string;
  }) {
    return this.db.transaction(async (tx) => {
      const [source] = await tx
        .select({
          id: books.id,
          libraryId: books.libraryId,
          libraryFolderId: books.libraryFolderId,
          folderPath: books.folderPath,
          primaryFileId: books.primaryFileId,
          organizationMode: libraries.organizationMode,
          formatPriority: libraries.formatPriority,
          status: books.status,
        })
        .from(books)
        .innerJoin(libraries, eq(libraries.id, books.libraryId))
        .where(eq(books.id, input.sourceBookId))
        .for('update')
        .limit(1);
      if (!source || source.status !== 'present') throw new Error('Source book no longer exists or is no longer present');

      const [file] = await tx
        .select({
          id: bookFiles.id,
          bookId: bookFiles.bookId,
          libraryFolderId: bookFiles.libraryFolderId,
          role: bookFiles.role,
          format: bookFiles.format,
          absolutePath: bookFiles.absolutePath,
          fileHash: bookFiles.fileHash,
        })
        .from(bookFiles)
        .where(eq(bookFiles.id, input.fileId))
        .for('update')
        .limit(1);
      if (
        !file ||
        file.bookId !== source.id ||
        file.libraryFolderId !== source.libraryFolderId ||
        file.role !== 'content' ||
        file.absolutePath !== input.sourcePath ||
        file.fileHash !== input.sourceHash
      ) {
        throw new Error('Source file changed before correction could be applied');
      }

      const [verification] = await tx
        .select({
          fileHash: bookContentVerifications.fileHash,
          status: bookContentVerifications.status,
          reviewStatus: bookContentVerifications.reviewStatus,
        })
        .from(bookContentVerifications)
        .where(eq(bookContentVerifications.bookFileId, input.fileId))
        .for('update')
        .limit(1);
      if (
        !verification ||
        verification.fileHash !== input.sourceHash ||
        verification.reviewStatus !== 'confirmed_mismatch' ||
        !['mismatch', 'inconclusive'].includes(verification.status)
      ) {
        throw new Error('The confirmed mismatch or its verification evidence changed before correction could be applied');
      }

      const sourceFilesBefore = await tx
        .select({
          id: bookFiles.id,
          absolutePath: bookFiles.absolutePath,
          format: bookFiles.format,
          role: bookFiles.role,
          sizeBytes: bookFiles.sizeBytes,
          mediaOverlayAvailable: bookFiles.mediaOverlayAvailable,
        })
        .from(bookFiles)
        .where(eq(bookFiles.bookId, source.id));
      const remainingFiles = sourceFilesBefore.filter((candidate) => candidate.id !== input.fileId);
      const remainingContent = remainingFiles.filter((candidate) => candidate.role === 'content');
      if (remainingContent.length === 0) throw new Error('The source book would be left without a content file');

      let destinationBookId: number;
      if (input.targetType === 'existing_book') {
        if (!input.targetBookId || input.targetBookId === source.id) throw new Error('Invalid destination book');
        const [target] = await tx
          .select({
            id: books.id,
            libraryId: books.libraryId,
            libraryFolderId: books.libraryFolderId,
            primaryFileId: books.primaryFileId,
            folderPath: books.folderPath,
            status: books.status,
          })
          .from(books)
          .where(eq(books.id, input.targetBookId))
          .for('update')
          .limit(1);
        if (
          !target ||
          target.status !== 'present' ||
          target.libraryId !== source.libraryId ||
          target.libraryFolderId !== source.libraryFolderId ||
          target.folderPath !== input.targetBookFolderPath
        ) {
          throw new Error('Destination book is no longer in the source library folder');
        }
        const targetContentFiles = await tx
          .select({ format: bookFiles.format, absolutePath: bookFiles.absolutePath })
          .from(bookFiles)
          .where(and(eq(bookFiles.bookId, target.id), eq(bookFiles.role, 'content')));
        if (
          targetContentFiles.some(
            (candidate) => (candidate.format || extname(candidate.absolutePath).slice(1)).toLowerCase() === input.format.toLowerCase(),
          )
        ) {
          throw new Error('Destination book already contains this format');
        }
        destinationBookId = target.id;
      } else {
        const title = input.title?.trim();
        const authorName = input.author?.trim();
        if (!title || !authorName) throw new Error('A title and author are required to create a new book');
        const [createdBook] = await tx
          .insert(books)
          .values({
            libraryId: source.libraryId,
            libraryFolderId: source.libraryFolderId,
            folderPath: input.destinationFolderPath,
            status: 'present',
          })
          .returning({ id: books.id });
        destinationBookId = createdBook.id;
        await tx.insert(bookMetadata).values({ bookId: destinationBookId, title });
        await tx.insert(authors).values({ name: authorName }).onConflictDoNothing();
        const [authorRow] = await tx
          .select({ id: authors.id, sortName: authors.sortName })
          .from(authors)
          .where(sql`lower(${authors.name}) = ${authorName.toLowerCase()}`)
          .limit(1);
        if (!authorRow) throw new Error('Could not resolve the new book author');
        await tx.insert(bookAuthors).values({ bookId: destinationBookId, authorId: authorRow.id, displayOrder: 0 });
        await tx
          .update(books)
          .set({ primaryAuthorSortName: authorRow.sortName ?? authorName })
          .where(eq(books.id, destinationBookId));
      }

      await tx
        .update(bookFiles)
        .set({
          bookId: destinationBookId,
          libraryFolderId: source.libraryFolderId,
          absolutePath: input.destinationPath,
          relPath: input.destinationRelPath,
          ino: input.fileStats.ino,
          sizeBytes: input.fileStats.sizeBytes,
          mtime: input.fileStats.mtime,
          format: input.format,
          updatedAt: new Date(),
        })
        .where(eq(bookFiles.id, input.fileId));

      await tx
        .update(bookContentVerifications)
        .set({
          reviewStatus: 'needs_recheck',
          reviewedBy: input.reviewedBy,
          reviewedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(bookContentVerifications.bookFileId, input.fileId));

      const [targetPrimary] = await tx.select({ primaryFileId: books.primaryFileId }).from(books).where(eq(books.id, destinationBookId)).limit(1);
      if (input.targetType === 'new_book') {
        await tx.update(books).set({ primaryFileId: input.fileId, updatedAt: new Date() }).where(eq(books.id, destinationBookId));
      } else if (targetPrimary?.primaryFileId == null) {
        const destinationFiles = await tx
          .select({
            id: bookFiles.id,
            format: bookFiles.format,
            sizeBytes: bookFiles.sizeBytes,
            mediaOverlayAvailable: bookFiles.mediaOverlayAvailable,
          })
          .from(bookFiles)
          .where(and(eq(bookFiles.bookId, destinationBookId), eq(bookFiles.role, 'content')));
        const destinationPrimary = selectPrimaryFileKeepingCurrent(destinationFiles, null, source.formatPriority ?? []);
        await tx
          .update(books)
          .set({ primaryFileId: destinationPrimary?.id ?? input.fileId, updatedAt: new Date() })
          .where(eq(books.id, destinationBookId));
      } else {
        await tx.update(books).set({ updatedAt: new Date() }).where(eq(books.id, destinationBookId));
      }

      const nextSourcePrimary = selectPrimaryFileKeepingCurrent(
        remainingContent,
        source.primaryFileId === input.fileId ? null : source.primaryFileId,
        source.formatPriority ?? [],
      );
      await tx
        .update(books)
        .set({
          primaryFileId: nextSourcePrimary?.id ?? null,
          ...((source.organizationMode === 'book_per_file' || source.folderPath === input.sourcePath) && nextSourcePrimary
            ? { folderPath: nextSourcePrimary.absolutePath }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(books.id, source.id));

      return { fileId: input.fileId, sourceBookId: source.id, destinationBookId, targetType: input.targetType };
    });
  }
}
