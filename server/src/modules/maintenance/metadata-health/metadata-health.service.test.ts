import { ConflictException, NotFoundException } from '@nestjs/common';
import { of } from 'rxjs';
import { collectSeriesSuggestions, MetadataHealthService } from './metadata-health.service';

describe('MetadataHealthService', () => {
  const user = { id: 7, isSuperuser: true } as never;
  function setup() {
    const row = {
      fileId: 4,
      status: 'mismatch',
      stale: false,
      detectedTitle: 'Dune',
      detectedAuthor: 'Frank Herbert',
      confidence: 0.98,
      source: 'ebook',
      reviewStatus: null,
    };
    const repo = {
      listMetadataHealth: vi.fn().mockResolvedValue({ items: [], total: 0 }),
      listBookIdentityEvidence: vi.fn().mockResolvedValue([row]),
      findIdentityMatches: vi.fn().mockResolvedValue([{ bookId: 9 }]),
    };
    const libraries = { findEditableLibraryIds: vi.fn().mockResolvedValue([2]) };
    const books = { verifyBookAccess: vi.fn().mockResolvedValue(undefined) };
    const pipeline = { getEffectiveProviderKeys: vi.fn().mockResolvedValue(['hardcover']) };
    const fetcher = {
      getStoredProviderContext: vi.fn().mockResolvedValue({ libraryId: 2 }),
      searchCandidates: vi.fn().mockReturnValue(of({ title: 'Dune', provider: 'hardcover' })),
    };
    const service = new MetadataHealthService(repo as never, libraries as never, books as never, pipeline as never, fetcher as never);
    return { service, repo, books, fetcher, row };
  }

  it('scopes the issue list to editable libraries', async () => {
    const { service, repo } = setup();
    await service.list(user, { page: 2, pageSize: 10, issue: 'identityConflict' });
    expect(repo.listMetadataHealth).toHaveBeenCalledWith([2], 10, 10, 'identityConflict', undefined);
  });

  it('looks up the actual identity and returns read-only local and provider suggestions', async () => {
    const { service, fetcher, books } = setup();
    await expect(service.suggestions(3, 4, user)).resolves.toMatchObject({
      localMatches: [{ bookId: 9 }],
      providerCandidates: [{ title: 'Dune' }],
      requiresReview: true,
    });
    expect(books.verifyBookAccess).toHaveBeenCalledWith(3, user, 'editor');
    expect(fetcher.searchCandidates).toHaveBeenCalledWith(expect.objectContaining({ title: 'Dune', author: 'Frank Herbert' }), ['hardcover']);
  });

  it('rejects stale evidence without contacting metadata providers', async () => {
    const { service, repo, row, fetcher } = setup();
    repo.listBookIdentityEvidence.mockResolvedValue([{ ...row, stale: true }]);
    await expect(service.suggestions(3, 4, user)).rejects.toBeInstanceOf(ConflictException);
    expect(fetcher.searchCandidates).not.toHaveBeenCalled();
  });

  it('does not allow selecting evidence from another book', async () => {
    const { service } = setup();
    await expect(service.suggestions(3, 99, user)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('series suggestions', () => {
  it('groups independent provider agreement and excludes unrelated works', () => {
    const result = collectSeriesSuggestions(
      [
        { title: 'Dune', authors: ['Frank Herbert'], seriesName: 'Dune', seriesIndex: '1', provider: 'hardcover', providerId: '1' },
        { title: 'Dune', authors: ['Frank Herbert'], seriesName: 'Dune', seriesIndex: '1', provider: 'goodreads', providerId: '2' },
        { title: 'Dune', authors: ['Other Writer'], seriesName: 'Wrong Series', provider: 'google', providerId: '3' },
      ] as never,
      'Dune',
      'Frank Herbert',
    );
    expect(result).toEqual([{ name: 'Dune', position: '1', providers: ['goodreads', 'hardcover'] }]);
  });
});
