import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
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
    const result = await this.repo.listMetadataHealth(ids, (page - 1) * pageSize, pageSize, dto.issue ?? 'all', user.isSuperuser ? undefined : user.contentFilters);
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
    if (file.stale || file.reviewStatus === 'false_positive' || file.reviewStatus === 'needs_recheck' ||
      (file.status !== 'match' && file.status !== 'mismatch') || (file.confidence ?? 0) < 0.85 ||
      !file.detectedTitle?.trim() || !file.detectedAuthor?.trim()) {
      throw new ConflictException('Recheck this content before requesting metadata suggestions');
    }
    const title = file.detectedTitle.trim();
    const author = file.detectedAuthor.trim();
    const filters = user.isSuperuser ? undefined : user.contentFilters;
    const ids = await this.libraries.findEditableLibraryIds(user);
    const stored = await this.fetcher.getStoredProviderContext(bookId, user);
    const keys = await this.pipeline.getEffectiveProviderKeys(stored.libraryId, stored.coverMedia);
    const [localMatches, providerCandidates] = await Promise.all([
      this.repo.findIdentityMatches(bookId, title, author, ids, filters),
      keys.length === 0 ? Promise.resolve([]) : firstValueFrom(this.fetcher.searchCandidates({
        userId: user.id, libraryId: stored.libraryId, title, author, titleIsExplicitQuery: true,
        isAudiobook: file.source === 'audiobook', mediaKind: file.source, resultsPerProvider: 3,
      }, keys).pipe(toArray())),
    ]);
    // Recheck after external requests before exposing the result.
    const latest = (await this.evidence(bookId, user)).find((entry) => entry.fileId === fileId);
    if (!latest || latest.stale || latest.detectedTitle !== file.detectedTitle || latest.detectedAuthor !== file.detectedAuthor ||
        latest.reviewStatus === 'false_positive' || latest.reviewStatus === 'needs_recheck') {
      throw new ConflictException('Verification evidence changed during metadata lookup');
    }
    return {
      fileId, identity: { title, author, confidence: file.confidence },
      localMatches, providerCandidates: providerCandidates.slice(0, 30),
      requiresReview: true as const,
    };
  }
}
