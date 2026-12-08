import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { MetadataCandidate } from '@bookorbit/types';
import { firstValueFrom, toArray } from 'rxjs';
import type { RequestUser } from '../../../common/types/request-user';
import { BookService } from '../../book/book.service';
import { LibraryService } from '../../library/library.service';
import { MetadataFetchPipeline } from '../../metadata-fetch/metadata-fetch-pipeline';
import { MetadataFetchService } from '../../metadata-fetch/metadata-fetch.service';
import { ContentVerificationRepository } from '../content-verification/content-verification.repository';
import type { MetadataHealthListDto } from './metadata-health.dto';

@Injectable()
export class MetadataHealthService {
  private readonly logger = new Logger(MetadataHealthService.name);
  constructor(
    private readonly repo: ContentVerificationRepository,
    private readonly libraries: LibraryService,
    private readonly books: BookService,
    private readonly pipeline: MetadataFetchPipeline,
    private readonly fetcher: MetadataFetchService,
  ) {}

  async list(user: RequestUser, dto: MetadataHealthListDto) {
    const page = dto.page ?? 1;
    const pageSize = dto.pageSize ?? 50;
    const ids = await this.libraries.findEditableLibraryIds(user);
    const startedAt = Date.now();
    const result = await this.repo.listMetadataHealth(
      ids,
      (page - 1) * pageSize,
      pageSize,
      dto.issue ?? 'all',
      user.isSuperuser ? undefined : user.contentFilters,
    );
    this.logger.log(`[metadata-health.list] page=${page} pageSize=${pageSize} libraries=${ids.length} durationMs=${Date.now() - startedAt}`);
    return { ...result, page, pageSize };
  }

  async evidence(bookId: number, user: RequestUser) {
    await this.books.verifyBookAccess(bookId, user, 'editor');
    const ids = await this.libraries.findEditableLibraryIds(user);
    return this.repo.listBookIdentityEvidence(bookId, ids, user.isSuperuser ? undefined : user.contentFilters);
  }

  /** Suggestions use independently detected content identity, never the incorrect stored provider IDs. */
  async suggestions(bookId: number, fileId: number, user: RequestUser) {
    const evidence = await this.evidence(bookId, user);
    const file = evidence.find((entry) => entry.fileId === fileId);
    if (!file) throw new NotFoundException('Verification evidence not found for this book');
    if (
      file.stale ||
      file.reviewStatus === 'false_positive' ||
      file.reviewStatus === 'needs_recheck' ||
      (file.status !== 'match' && file.status !== 'mismatch') ||
      (file.confidence ?? 0) < 0.85 ||
      !file.detectedTitle?.trim() ||
      !file.detectedAuthor?.trim()
    ) {
      throw new ConflictException('Recheck this content before requesting metadata suggestions');
    }
    const title = file.detectedTitle.trim();
    const author = file.detectedAuthor.trim();
    const filters = user.isSuperuser ? undefined : user.contentFilters;
    const ids = await this.libraries.findEditableLibraryIds(user);
    const stored = await this.fetcher.getStoredProviderContext(bookId, user);
    const keys = await this.pipeline.getEffectiveProviderKeys(stored.libraryId, stored.coverMedia);
    const startedAt = Date.now();
    this.logger.log(`[metadata-health.suggestions] [start] bookId=${bookId} fileId=${fileId} providers=${keys.length}`);
    const [localMatches, providerCandidates] = await Promise.all([
      this.repo.findIdentityMatches(bookId, title, author, ids, filters),
      keys.length === 0
        ? Promise.resolve([])
        : firstValueFrom(
            this.fetcher
              .searchCandidates(
                {
                  userId: user.id,
                  libraryId: stored.libraryId,
                  title,
                  author,
                  titleIsExplicitQuery: true,
                  isAudiobook: file.source === 'audiobook',
                  mediaKind: file.source,
                  resultsPerProvider: 3,
                },
                keys,
              )
              .pipe(toArray()),
          ),
    ]).catch((error: unknown) => {
      this.logger.warn(`[metadata-health.suggestions] [fail] bookId=${bookId} fileId=${fileId} errorType=${error instanceof Error ? error.name : 'Unknown'} durationMs=${Date.now() - startedAt}`);
      throw error;
    });
    // Recheck after external requests before exposing the result.
    const latest = (await this.evidence(bookId, user)).find((entry) => entry.fileId === fileId);
    if (
      !latest ||
      latest.stale ||
      latest.detectedTitle !== file.detectedTitle ||
      latest.detectedAuthor !== file.detectedAuthor ||
      latest.reviewStatus === 'false_positive' ||
      latest.reviewStatus === 'needs_recheck' ||
      latest.status !== file.status ||
      (latest.confidence ?? 0) < 0.85
    ) {
      this.logger.warn(`[metadata-health.suggestions] bookId=${bookId} fileId=${fileId} evidenceChanged=true`);
      throw new ConflictException('Verification evidence changed during metadata lookup');
    }
    this.logger.log(`[metadata-health.suggestions] [end] bookId=${bookId} fileId=${fileId} localMatches=${localMatches.length} providerCandidates=${providerCandidates.length} durationMs=${Date.now() - startedAt}`);
    return {
      fileId,
      identity: { title, author, confidence: file.confidence },
      localMatches,
      providerCandidates: providerCandidates.slice(0, 30),
      seriesSuggestions: collectSeriesSuggestions(providerCandidates, title, author),
      requiresReview: true as const,
    };
  }
}

/** Only providers with an exact normalized work identity contribute to series recommendations. */
export function collectSeriesSuggestions(candidates: readonly MetadataCandidate[], title: string, author: string) {
  const normalize = (value: string) =>
    value
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  const groups = new Map<string, { name: string; position: string | null; providers: Set<string> }>();
  for (const candidate of candidates) {
    if (
      !candidate.title ||
      normalize(candidate.title) !== normalize(title) ||
      !candidate.authors?.some((name) => normalize(name) === normalize(author)) ||
      !candidate.seriesName?.trim()
    )
      continue;
    const position = candidate.seriesIndex == null ? null : String(candidate.seriesIndex);
    const key = JSON.stringify([normalize(candidate.seriesName), position]);
    const group = groups.get(key) ?? { name: candidate.seriesName.trim(), position, providers: new Set<string>() };
    group.providers.add(candidate.provider);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => ({ ...group, providers: [...group.providers].sort() }))
    .sort((a, b) => b.providers.length - a.providers.length || a.name.localeCompare(b.name));
}
