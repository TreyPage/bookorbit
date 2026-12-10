import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, createReadStream } from 'node:fs';
import { access, copyFile, link, mkdir, realpath, rmdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import type { RequestUser } from '../../../common/types/request-user';
import { FileLockService, bookOperationLockKey } from '../../../common/services/file-lock.service';
import { SelfWriteRegistry } from '../../../common/services/self-write-registry.service';
import { computeFileHash } from '../../../common/utils/file-hash.utils';
import { FileWriteService } from '../../file-write/file-write.service';
import { LibraryService } from '../../library/library.service';
import { AudiobookOpeningTranscriptionService, EmptyAudioSampleError } from './audiobook-opening-transcription.service';
import { ContentVerificationAiService, type ContentVerificationComparison } from './content-verification-ai.service';
import { inspectAudioIntegrity } from './audio-integrity';
import { extractEpubContentEvidence } from './epub-content-evidence';
import { ContentVerificationRepository } from './content-verification.repository';

const MIN_VERIFICATION_CONFIDENCE = 0.85;
const AUDIO_EXTENSIONS = new Set(['.m4b', '.m4a', '.mp3', '.aac', '.flac', '.ogg', '.opus', '.wav']);

export type StagedVerificationPolicy = 'metadata' | 'advisory' | 'required';
export type StagedVerificationDecision =
  | { status: 'skipped'; holdReason: null }
  | { status: 'match' | 'mismatch' | 'inconclusive'; holdReason: string | null; confidence: number }
  | { status: 'error' | 'not_ready'; holdReason: string | null };

export interface StagedVerificationInput {
  title: string;
  authors: string[];
  files: Array<{ path: string; format: string; label: string }>;
  dockFileId?: number;
}
export interface StagedVerificationResult {
  status: 'match' | 'mismatch' | 'inconclusive';
  source: 'ebook' | 'audiobook';
  expectedTitle: string;
  expectedAuthors: string[];
  detectedTitle: string | null;
  detectedAuthor: string | null;
  confidence: number;
  explanation: string;
  evidence: Array<{ label: string; text: string }>;
  model: string;
  verifiedAt: string;
  persisted: boolean;
  formats: Array<{
    source: 'ebook' | 'audiobook';
    status: 'match' | 'mismatch' | 'inconclusive';
    detectedTitle: string | null;
    detectedAuthor: string | null;
  }>;
}

export function stagedContentFiles(
  row: { absolutePath: string; format: string | null; fileName: string },
  unitFiles: Array<{ absolutePath: string; format: string | null; fileName: string; role: string }>,
) {
  const files = unitFiles
    .filter((file) => file.role === 'content')
    .map((file) => ({ path: file.absolutePath, format: file.format ?? '', label: file.fileName }));
  if (row.format && !files.some((file) => file.path === row.absolutePath)) {
    files.unshift({ path: row.absolutePath, format: row.format, label: row.fileName });
  }
  return files;
}

@Injectable()
export class ContentVerificationService {
  private readonly logger = new Logger(ContentVerificationService.name);
  /** Serializes verification globally so STT and comparison never overlap. */
  private verificationTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly repository: ContentVerificationRepository,
    private readonly libraryService: LibraryService,
    private readonly ai: ContentVerificationAiService,
    private readonly transcription: AudiobookOpeningTranscriptionService,
    private readonly config: ConfigService,
    private readonly fileLock: FileLockService,
    private readonly selfWriteRegistry: SelfWriteRegistry,
    private readonly fileWriteService: FileWriteService,
  ) {}

  isAiConfigured(): boolean {
    return this.ai.isConfigured();
  }

  isTranscriptionConfigured(): boolean {
    return this.transcription.isConfigured();
  }

  async transcribeChapterSample(path: string, offsetSeconds: number, sampleSeconds: number, signal?: AbortSignal) {
    return this.serializeVerification(async () => {
      signal?.throwIfAborted();
      const result = await this.transcription.transcribe(path, offsetSeconds, sampleSeconds);
      signal?.throwIfAborted();
      return result;
    });
  }

  async testIdentityProvider() {
    return this.serializeVerification(async () => {
      const started = Date.now();
      const modelConfigured = this.ai.isConfigured();
      if (!modelConfigured) return { status: 'not_configured', durationMs: 0 };
      try {
        const result = await this.ai.compare({
          expectedTitle: 'The Lantern Archive',
          expectedAuthors: ['Morgan Vale'],
          source: 'ebook',
          force: true,
          evidence: [{ label: 'title.xhtml', text: 'The Lantern Archive by Morgan Vale' }],
        });
        return { status: result.status === 'match' ? 'passed' : 'unexpected_result', durationMs: Date.now() - started };
      } catch (error) {
        return {
          status: error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : 'failed',
          durationMs: Date.now() - started,
        };
      }
    });
  }

  async testTranscriptionProvider() {
    return this.serializeVerification(() => this.transcription.testProvider());
  }

  async providerHealth() {
    const [ai, transcription] = await Promise.all([this.ai.health(), this.transcription.health()]);
    return { ai, transcription };
  }

  async getHistory(user: RequestUser, fileId: number) {
    await this.getAccessibleFile(user, fileId);
    return this.repository.verificationHistory(fileId);
  }

  async verifyFileForSystem(fileId: number) {
    const user = { id: 0, isSuperuser: true } as RequestUser;
    return this.verifyFile(user, fileId, false);
  }

  async list(user: RequestUser, page = 1, pageSize = 50, filter: 'all' | 'needs_review' | 'reviewed' | 'mismatch' | 'verified' | 'unverified' | 'history' = 'all') {
    const libraryIds = await this.libraryService.findAccessibleLibraryIds(user);
    const result = await this.repository.listCandidates(
      libraryIds,
      (page - 1) * pageSize,
      pageSize,
      filter,
      user.isSuperuser ? undefined : user.contentFilters,
    );
    return { ...result, page, pageSize, totalPages: Math.max(1, Math.ceil(result.total / pageSize)) };
  }

  async getResult(user: RequestUser, fileId: number) {
    const file = await this.getAccessibleFile(user, fileId);
    const result = await this.repository.findResultForFile(fileId);
    if (!result) return null;
    return {
      ...result,
      stale:
        result.fileHash !== file.fileHash ||
        result.unitFingerprint !== file.unitFingerprint ||
        result.expectedTitle !== file.title?.trim() ||
        JSON.stringify(result.expectedAuthors) !== JSON.stringify(file.authors),
    };
  }

  async reviewFile(user: RequestUser, fileId: number, reviewStatus: 'confirmed_mismatch' | 'false_positive' | 'needs_recheck', reviewNote?: string) {
    return this.fileLock.withLock(`content-verification-file:${fileId}`, async () => {
      const file = await this.getAccessibleFile(user, fileId, true);
      const existing = await this.repository.findResultForFile(fileId);
      if (!existing) throw new NotFoundException('Content verification result not found');
      if (
        reviewStatus !== 'needs_recheck' &&
        (existing.fileHash !== file.fileHash ||
          existing.unitFingerprint !== file.unitFingerprint ||
          existing.expectedTitle !== file.title?.trim() ||
          JSON.stringify(existing.expectedAuthors) !== JSON.stringify(file.authors))
      ) {
        throw new BadRequestException('Verification result is stale; recheck the file first');
      }
      if (reviewStatus !== 'needs_recheck' && !['mismatch', 'inconclusive'].includes(existing.status)) {
        throw new BadRequestException('Only mismatch or inconclusive AI results can be confirmed or marked as false positives');
      }
      const result = await this.repository.updateReview(fileId, {
        reviewStatus,
        reviewNote: reviewNote?.trim() || null,
        reviewedBy: user.id,
        reviewedAt: new Date(),
      });
      if (!result) throw new NotFoundException('Content verification result not found');
      if (reviewStatus === 'needs_recheck') await this.repository.enqueueJobs([fileId], true);
      return {
        ...result,
        stale:
          result.fileHash !== file.fileHash ||
          result.unitFingerprint !== file.unitFingerprint ||
          result.expectedTitle !== file.title?.trim() ||
          JSON.stringify(result.expectedAuthors) !== JSON.stringify(file.authors),
      };
    });
  }

  async previewCorrection(
    user: RequestUser,
    fileId: number,
    input: { targetType: 'existing_book' | 'new_book'; targetBookId?: number; title?: string; author?: string },
  ) {
    const libraryIds = await this.libraryService.findEditableLibraryIds(user);
    const context = await this.repository.findCorrectionContext(
      fileId,
      libraryIds,
      input.targetBookId,
      user.isSuperuser ? undefined : user.contentFilters,
    );
    if (!context) throw new NotFoundException('Book file not found or not editable');
    const { source, contentFileCount, audioContentCount, target, targetFormatCount } = context;

    if (source.role !== 'content') throw new BadRequestException('Only ebook or audiobook content files can be corrected');
    if (source.reviewStatus !== 'confirmed_mismatch') {
      throw new BadRequestException('Confirm the content mismatch before preparing a file correction');
    }
    if (!source.fileHash || source.verificationFileHash !== source.fileHash || source.verificationStale) {
      throw new BadRequestException('The verification result is stale; verify the current file again before correcting it');
    }
    const supported = new Set(['epub', 'm4b', 'm4a', 'mp3', 'aac', 'flac', 'ogg', 'opus', 'wav']);
    const extension = extname(source.absolutePath).toLowerCase();
    if (!supported.has(extension.slice(1))) throw new BadRequestException('File correction currently supports EPUB and audiobook formats');
    if (contentFileCount < 2) throw new BadRequestException('A file-level split requires another content file to remain in the original book');
    if (audioContentCount > 1 && ['.m4b', '.m4a', '.mp3', '.aac', '.flac', '.ogg', '.opus', '.wav'].includes(extension)) {
      throw new BadRequestException('This audiobook has multiple audio parts. Multipart audiobooks must be corrected as a complete unit');
    }

    const safeSegment = (value: string, maxBytes = 180) => {
      const normalized = value
        .normalize('NFKC')
        .replace(/[/:*?"<>|]/g, '-')
        .replace(/\\/g, '-')
        .replace(/\p{Cc}/gu, '-')
        .replace(/[. ]+$/g, '')
        .trim();

      let sanitized = '';
      for (const character of normalized) {
        if (Buffer.byteLength(sanitized + character, 'utf8') > maxBytes) break;
        sanitized += character;
      }
      return sanitized.trim() || 'Untitled';
    };
    let destinationBookId: number | null = null;
    let destinationFolderPath: string;
    let destinationPath: string;
    let destinationTitle: string;

    if (input.targetType === 'existing_book') {
      if (!input.targetBookId || !target) throw new BadRequestException('Choose an existing destination book');
      if (target.bookId === source.bookId) throw new BadRequestException('The destination must be a different book');
      if (target.libraryId !== source.libraryId || target.libraryFolderId !== source.libraryFolderId) {
        throw new BadRequestException('A file can only be moved to another book in the same library folder');
      }
      if (source.organizationMode !== 'book_per_folder') {
        throw new BadRequestException('Joining another book is supported only in folder-organized libraries');
      }
      if (targetFormatCount > 0) throw new BadRequestException('The destination book already contains this format');
      destinationBookId = target.bookId;
      destinationFolderPath = target.destinationFolderPath;
      const targetStem = target.title?.trim() ? safeSegment(target.title) : basename(source.absolutePath, extension);
      destinationPath = join(destinationFolderPath, `${targetStem}${extension}`);
      destinationTitle = target.title ?? 'Untitled book';
    } else {
      const title = input.title?.trim();
      const author = input.author?.trim();
      if (!title || !author) throw new BadRequestException('Provide the detected book title and author');
      const stem = safeSegment(title);
      const authorSegment = safeSegment(author, 120);
      const combinedSegment = safeSegment(`${stem} - ${authorSegment}`, 240);
      if (source.organizationMode === 'book_per_folder') {
        destinationFolderPath = join(dirname(source.bookFolderPath), combinedSegment);
        destinationPath = join(destinationFolderPath, `${stem}${extension}`);
      } else {
        destinationPath = join(dirname(source.absolutePath), `${combinedSegment}${extension}`);
        destinationFolderPath = destinationPath;
      }
      destinationTitle = title;
    }

    const root = resolve(source.libraryFolderPath);
    const destination = resolve(destinationPath);
    const folder = resolve(destinationFolderPath);
    const isWithinLibrary = (candidate: string) => {
      const relativePath = relative(root, candidate);
      return relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
    };
    if (!isWithinLibrary(destination) || !isWithinLibrary(folder)) {
      throw new BadRequestException('The proposed destination is outside the library folder');
    }

    if (destination !== resolve(source.absolutePath)) {
      try {
        await access(destination);
        throw new BadRequestException('The proposed destination file already exists');
      } catch (error) {
        if (error instanceof BadRequestException) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (input.targetType === 'existing_book') {
      try {
        await access(destinationFolderPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new BadRequestException('The destination book folder is not available on disk');
        }
        throw error;
      }
    }
    if (input.targetType === 'new_book' && source.organizationMode === 'book_per_folder') {
      try {
        await access(destinationFolderPath);
        throw new BadRequestException('A folder with the proposed book name already exists');
      } catch (error) {
        if (error instanceof BadRequestException) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }

    if (input.targetType === 'new_book' && (await this.repository.isBookFolderPathTaken(source.libraryId, destinationFolderPath))) {
      throw new BadRequestException('A book record already uses the proposed destination path');
    }

    return {
      fileId,
      sourceBookId: source.bookId,
      sourceBookTitle: source.title,
      sourcePath: source.absolutePath,
      destinationType: input.targetType,
      destinationBookId,
      destinationTitle,
      destinationFolderPath,
      destinationPath,
      fileFormat: source.format || extension.slice(1).toLowerCase(),
      verificationStatus: source.verificationStatus,
      reviewStatus: source.reviewStatus,
      requiresApproval: true,
      executionAvailable: true,
    };
  }

  async searchCorrectionTargets(user: RequestUser, fileId: number, query = '') {
    const libraryIds = await this.libraryService.findEditableLibraryIds(user);
    const targets = await this.repository.findCorrectionTargets(
      fileId,
      libraryIds,
      query.slice(0, 200),
      user.isSuperuser ? undefined : user.contentFilters,
    );
    if (!targets) throw new NotFoundException('Book file not found or not editable');
    return targets;
  }

  async executeCorrection(
    user: RequestUser,
    fileId: number,
    input: { targetType: 'existing_book' | 'new_book'; targetBookId?: number; title?: string; author?: string },
  ) {
    const initialPreview = await this.previewCorrection(user, fileId, input);
    const lockBookIds = [initialPreview.sourceBookId, ...(initialPreview.destinationBookId ? [initialPreview.destinationBookId] : [])];
    const lockKeys = [...new Set(lockBookIds)].sort((a, b) => a - b).map(bookOperationLockKey);
    const pathLockKeys = [...new Set([initialPreview.sourcePath, initialPreview.destinationPath])].sort();
    const withPathLocks = async <T>(index: number, operation: () => Promise<T>): Promise<T> => {
      if (index >= pathLockKeys.length) return operation();
      return this.fileLock.withLock(pathLockKeys[index], () => withPathLocks(index + 1, operation));
    };
    const withBookLocks = async <T>(index: number, operation: () => Promise<T>): Promise<T> => {
      if (index >= lockKeys.length) return operation();
      return this.fileLock.withLock(lockKeys[index], () => withBookLocks(index + 1, operation));
    };

    const correctionResult = await withBookLocks(0, () =>
      withPathLocks(0, () =>
        this.fileLock.withLock(`content-verification-file:${fileId}`, async () => {
          const preview = await this.previewCorrection(user, fileId, input);
          if (preview.sourceBookId !== initialPreview.sourceBookId || preview.destinationPath !== initialPreview.destinationPath) {
            throw new BadRequestException('The source book changed while preparing this correction; preview it again');
          }
          const libraryIds = await this.libraryService.findEditableLibraryIds(user);
          const context = await this.repository.findCorrectionContext(
            fileId,
            libraryIds,
            input.targetBookId,
            user.isSuperuser ? undefined : user.contentFilters,
          );
          if (!context || context.source.absolutePath !== preview.sourcePath) {
            throw new BadRequestException('The source file changed while preparing this correction; preview it again');
          }
          const rootRealPath = await realpath(context.source.libraryFolderPath);
          const sourceRealPath = await realpath(preview.sourcePath);
          const destinationParentPath =
            input.targetType === 'new_book' && context.source.organizationMode === 'book_per_folder'
              ? dirname(preview.destinationFolderPath)
              : dirname(preview.destinationPath);
          const destinationParentRealPath = await realpath(destinationParentPath);
          const isInsideLibrary = (candidate: string) => {
            const relativePath = relative(rootRealPath, candidate);
            return relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
          };
          if (!isInsideLibrary(sourceRealPath) || !isInsideLibrary(destinationParentRealPath)) {
            throw new BadRequestException('The source or destination resolves outside the library folder');
          }
          const sourceHash = await computeFileHash(preview.sourcePath);
          if (sourceHash !== context.source.fileHash || sourceHash !== context.source.verificationFileHash) {
            throw new BadRequestException('The source file changed after verification; run content verification again');
          }

          const sourcePath = preview.sourcePath;
          const destinationPath = preview.destinationPath;
          const samePath = resolve(sourcePath) === resolve(destinationPath);
          const stagingPath = samePath ? null : join(dirname(destinationPath), `.bookorbit-correction-${fileId}-${randomUUID()}.tmp`);
          const watchedPaths = [sourcePath, destinationPath, ...(stagingPath ? [stagingPath] : []), dirname(sourcePath), dirname(destinationPath)];
          return this.selfWriteRegistry.track(watchedPaths, async () => {
            let createdDestinationFolder = false;
            if (samePath) {
              // The file is already named and located correctly; only its book association changes.
            } else if (input.targetType === 'new_book' && context.source.organizationMode === 'book_per_folder') {
              await mkdir(preview.destinationFolderPath);
              createdDestinationFolder = true;
            } else {
              await mkdir(dirname(destinationPath), { recursive: true });
            }
            let stagingCreated = false;
            let destinationCreated = false;
            let databaseCommitted = false;
            let preserveStagedFile = false;
            const fallbackLinkErrors = new Set(['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP']);

            try {
              if (!samePath && stagingPath) {
                try {
                  await link(sourcePath, stagingPath);
                  stagingCreated = true;
                } catch (error) {
                  const code = (error as NodeJS.ErrnoException).code;
                  if (!code || !fallbackLinkErrors.has(code)) throw error;
                  await copyFile(sourcePath, stagingPath, fsConstants.COPYFILE_EXCL);
                  stagingCreated = true;
                }

                const stagedHash = await computeFileHash(stagingPath);
                if (stagedHash !== sourceHash) throw new Error('The staged file did not retain its verified content hash');

                try {
                  await link(stagingPath, destinationPath);
                  destinationCreated = true;
                } catch (error) {
                  const code = (error as NodeJS.ErrnoException).code;
                  if (!code || !fallbackLinkErrors.has(code)) throw error;
                  await copyFile(stagingPath, destinationPath, fsConstants.COPYFILE_EXCL);
                  destinationCreated = true;
                }

                await unlink(stagingPath);
                stagingCreated = false;
              }

              const destinationStats = await stat(destinationPath, { bigint: true });
              const destinationHash = await computeFileHash(destinationPath);
              if (destinationHash !== sourceHash) throw new Error('The moved file did not retain its verified content hash');

              let result: {
                fileId: number;
                sourceBookId: number;
                destinationBookId: number;
                targetType: 'existing_book' | 'new_book';
              };
              try {
                result = await this.repository.applyFileCorrection({
                  fileId,
                  sourceBookId: preview.sourceBookId,
                  targetBookId: preview.destinationBookId ?? undefined,
                  targetType: input.targetType,
                  destinationPath,
                  destinationFolderPath: preview.destinationFolderPath,
                  targetBookFolderPath: context.target?.folderPath,
                  destinationRelPath: relative(context.source.libraryFolderPath, destinationPath),
                  sourcePath,
                  sourceHash,
                  format: preview.fileFormat,
                  reviewedBy: user.id,
                  fileStats: {
                    ino: destinationStats.ino,
                    sizeBytes: Number(destinationStats.size),
                    mtime: destinationStats.mtime,
                  },
                  title: input.title,
                  author: input.author,
                });
                databaseCommitted = true;
              } catch (databaseError) {
                let persistedLocation: Awaited<ReturnType<ContentVerificationRepository['findCorrectionFileLocation']>>;
                try {
                  persistedLocation = await this.repository.findCorrectionFileLocation(fileId);
                } catch {
                  preserveStagedFile = true;
                  throw new Error(
                    'The database outcome is uncertain. Both the original file "' +
                      sourcePath +
                      '" and staged file "' +
                      destinationPath +
                      '" have been retained for safety.',
                    { cause: databaseError },
                  );
                }

                const persistedAtDestination = Boolean(
                  persistedLocation &&
                  persistedLocation.absolutePath === destinationPath &&
                  (input.targetType === 'new_book'
                    ? persistedLocation.bookId !== preview.sourceBookId
                    : persistedLocation.bookId === preview.destinationBookId),
                );
                if (persistedAtDestination) {
                  databaseCommitted = true;
                  result = {
                    fileId,
                    sourceBookId: preview.sourceBookId,
                    destinationBookId: persistedLocation.bookId,
                    targetType: input.targetType,
                  };
                } else if (persistedLocation && persistedLocation.absolutePath === sourcePath && persistedLocation.bookId === preview.sourceBookId) {
                  throw databaseError;
                } else {
                  preserveStagedFile = true;
                  throw new Error(
                    'The database outcome is uncertain. Both the original file "' +
                      sourcePath +
                      '" and staged file "' +
                      destinationPath +
                      '" have been retained for safety.',
                    { cause: databaseError },
                  );
                }
              }

              let sourceCleanupPending = false;
              if (!samePath) {
                try {
                  await unlink(sourcePath);
                } catch (cleanupError) {
                  if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') sourceCleanupPending = true;
                }
              }

              return {
                ...result,
                previousPath: sourcePath,
                currentPath: destinationPath,
                verificationEvidencePreserved: true,
                verificationRequiresRecheck: true,
                sourceCleanupPending,
                requiresRescan: false,
              };
            } catch (error) {
              if (!databaseCommitted && !preserveStagedFile && stagingCreated && stagingPath) {
                try {
                  await unlink(stagingPath);
                } catch (cleanupError) {
                  if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') preserveStagedFile = true;
                }
              }
              if (destinationCreated && !databaseCommitted && !preserveStagedFile) {
                try {
                  await unlink(destinationPath);
                } catch (cleanupError) {
                  if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
                    preserveStagedFile = true;
                  }
                }
              }
              if (createdDestinationFolder && !preserveStagedFile) {
                await rmdir(preview.destinationFolderPath).catch(() => undefined);
              }
              if (preserveStagedFile) {
                throw new Error(
                  'Correction did not complete cleanly. The original file remains at "' +
                    sourcePath +
                    '" and a temporary or destination file may remain. Inspect the destination folder before retrying.',
                  { cause: error },
                );
              }
              throw error;
            }
          });
        }),
      ),
    );

    // The file has been reassigned and the book locks are released. Write only this corrected
    // format using the destination book's metadata; never rewrite the destination's sibling files.
    let embeddedMetadataWrite: Awaited<ReturnType<FileWriteService['writeMetadataToFile']>>;
    try {
      embeddedMetadataWrite = await this.fileWriteService.writeMetadataToFile(correctionResult.destinationBookId, fileId, user.id);
    } catch (error) {
      embeddedMetadataWrite = {
        status: 'failed',
        fieldsWritten: [],
        durationMs: 0,
        reason: error instanceof Error ? error.message : 'embedded metadata write failed',
      };
    }

    return { ...correctionResult, embeddedMetadataWrite };
  }

  /**
   * Verify a staged Book Dock unit without importing it or persisting a library verification row.
   * For multipart audiobooks, initially sample three evenly distributed content parts (first,
   * middle, and last), expanding to five when identity remains inconclusive.
   */
  stagedPolicy(): StagedVerificationPolicy {
    const value = this.config.get<string>('contentVerification.importPolicy');
    return value === 'advisory' || value === 'required' ? value : 'metadata';
  }

  async decideStagedImport(input: StagedVerificationInput): Promise<StagedVerificationDecision> {
    const policy = this.stagedPolicy();
    if (policy === 'metadata') return { status: 'skipped', holdReason: null };
    try {
      const result = await this.verifyStagedContent(input);
      const hold = result.status === 'mismatch' || (policy === 'required' && result.status !== 'match');
      return {
        status: result.status,
        confidence: result.confidence,
        holdReason: hold ? `AI content verification: ${result.status}. ${result.explanation}` : null,
      };
    } catch {
      return {
        status: 'error',
        holdReason: policy === 'required' ? 'AI content verification could not complete; manual review is required.' : null,
      };
    }
  }

  async checkStagedImport(input: StagedVerificationInput): Promise<string | null> {
    return (await this.decideStagedImport(input)).holdReason;
  }

  async getStagedResult(input: StagedVerificationInput): Promise<StagedVerificationResult | null> {
    if (input.dockFileId === undefined) return null;
    return this.repository.readStagedResult<StagedVerificationResult>(input.dockFileId, await this.stagedFingerprint(input));
  }

  async verifyStagedContent(input: StagedVerificationInput): Promise<StagedVerificationResult> {
    return this.serializeVerification(async () => {
      if (input.dockFileId === undefined) return this.verifyStagedContentUnlocked(input);
      const fingerprint = await this.stagedFingerprint(input);
      const saved = await this.repository.readStagedResult<StagedVerificationResult>(input.dockFileId, fingerprint);
      if (saved && saved.status !== 'inconclusive') return saved;
      const result = await this.verifyStagedContentUnlocked(input);
      if (fingerprint !== (await this.stagedFingerprint(input))) throw new BadRequestException('Staged content changed during verification');
      const persisted = { ...result, persisted: true };
      await this.repository.saveStagedResult(input.dockFileId, fingerprint, persisted);
      return persisted;
    });
  }

  private async stagedFingerprint(input: StagedVerificationInput): Promise<string> {
    const fingerprint = createHash('sha256').update(
      JSON.stringify([
        'staged-v4',
        input.title.trim(),
        input.authors,
        this.config.get('contentVerification.aiModel'),
        this.config.get('contentVerification.aiBaseUrl'),
        this.config.get('contentVerification.sttModel'),
        this.config.get('contentVerification.sttBaseUrl'),
      ]),
    );
    for (const file of input.files) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file.path)) hash.update(chunk as Buffer);
      fingerprint.update(JSON.stringify([file.format, hash.digest('hex')]));
    }
    return fingerprint.digest('hex');
  }

  private async verifyStagedContentUnlocked(input: StagedVerificationInput): Promise<StagedVerificationResult> {
    const title = input.title.trim();
    if (!title) throw new BadRequestException('Book Dock metadata must have a title before content can be verified');
    const ebooks = input.files.filter((file) => extname(file.path).toLowerCase() === '.epub');
    const audio = input.files.filter((file) => AUDIO_EXTENSIONS.has(extname(file.path).toLowerCase()));
    const unsupported = input.files.length - ebooks.length - audio.length;
    const results: Array<
      Omit<ContentVerificationComparison, 'evidence'> & {
        source: 'ebook' | 'audiobook';
        evidence: Array<{ label: string; text: string }>;
        models: string[];
      }
    > = [];
    for (const file of ebooks) {
      const inspection = await this.logIntegrity('epub', () => extractEpubContentEvidence(file.path));
      if (inspection.integrityIssues?.length) {
        results.push({
          status: 'mismatch',
          source: 'ebook',
          detectedTitle: null,
          detectedAuthor: null,
          confidence: 1,
          explanation: 'EPUB structural integrity check failed.',
          evidence: inspection.integrityIssues.map((text) => ({ label: 'EPUB integrity', text })),
          models: [],
        });
        continue;
      }
      const evidence = inspection.documents.map((document) => ({
        label: document.likelyTitlePage ? `Likely title page: ${document.path}` : document.path,
        text: document.text,
      }));
      if (evidence.length === 0) throw new BadRequestException('No readable XHTML content was found in this EPUB');
      const comparison = await this.compareEpubEvidence(file.path, title, input.authors, evidence);
      results.push({ ...comparison, status: this.finalStatus(comparison), source: 'ebook' as const, evidence, models: [] as string[] });
    }
    if (audio.length > 0) {
      const issues: Array<{ label: string; text: string }> = [];
      for (const part of audio) {
        const issue = await this.logIntegrity('audio', () => inspectAudioIntegrity(part.path, this.config.get<string>('audioTools.ffprobePath') || 'ffprobe'));
        if (issue) issues.push({ label: part.label, text: issue });
      }
      if (issues.length) {
        results.push({
          status: 'mismatch',
          source: 'audiobook',
          detectedTitle: null,
          detectedAuthor: null,
          confidence: 1,
          explanation: 'Audiobook structural integrity check failed.',
          evidence: issues,
          models: [],
        });
      } else {
        results.push(await this.verifyAudioParts(title, input.authors, audio));
      }
    }
    if (results.length === 0) throw new BadRequestException('Pre-import content verification supports EPUB ebooks and common audiobook formats');
    const selected = results.find((r) => r.status === 'mismatch') ?? results.find((r) => r.status === 'inconclusive') ?? results[0]!;
    const status = selected.status === 'match' && unsupported > 0 ? 'inconclusive' : selected.status;
    const aiModel = this.config.get<string>('contentVerification.aiModel') || 'qwen3.5:4b';
    return {
      status,
      source: selected.source,
      expectedTitle: title,
      expectedAuthors: input.authors,
      detectedTitle: selected.detectedTitle,
      detectedAuthor: selected.detectedAuthor,
      confidence: selected.confidence,
      explanation: unsupported > 0 && status === 'inconclusive' ? 'One or more content formats cannot be verified.' : selected.explanation,
      evidence: results.flatMap((r) => r.evidence),
      model: [...new Set(results.flatMap((r) => r.models))].concat(aiModel).join(' + '),
      verifiedAt: new Date().toISOString(),
      persisted: false,
      formats: results.map((r) => ({ source: r.source, status: r.status, detectedTitle: r.detectedTitle, detectedAuthor: r.detectedAuthor })),
    };
  }

  private async logIntegrity<T>(format: string, inspect: () => Promise<T>): Promise<T> {
    const started = Date.now();
    this.logger.log(`[content-verification.integrity] format=${format} started`);
    try {
      const result = await inspect();
      this.logger.log(`[content-verification.integrity] format=${format} completed durationMs=${Date.now() - started}`);
      return result;
    } catch (error) {
      const errorType = error instanceof Error ? error.name : 'Unknown';
      this.logger.warn(`[content-verification.integrity] format=${format} failed errorType=${errorType} durationMs=${Date.now() - started}`);
      throw error;
    }
  }

  private finalStatus(comparison: { status: 'match' | 'mismatch' | 'inconclusive'; confidence: number; detectedTitle: string | null }) {
    return comparison.confidence < MIN_VERIFICATION_CONFIDENCE || !comparison.detectedTitle ? ('inconclusive' as const) : comparison.status;
  }

  private async compareEpubEvidence(path: string, title: string, authors: string[], evidence: Array<{ label: string; text: string }>, force = false) {
    const first = await this.ai.compare({ expectedTitle: title, expectedAuthors: authors, source: 'ebook', evidence, force });
    if (this.finalStatus(first) !== 'inconclusive') return first;
    const expanded = await this.logIntegrity('epub', () => extractEpubContentEvidence(path, {
      expanded: true,
      excludePaths: evidence.map((item) => item.label.replace(/^Likely title page: /, '')),
    }));
    const additional = expanded.documents.map((document) => ({
      label: document.likelyTitlePage ? `Likely title page: ${document.path}` : document.path,
      text: document.text,
    })).filter((item) => !evidence.some((old) => old.text === item.text));
    if (!additional.length || expanded.integrityIssues?.length) return first;
    // Retain original front matter and reserve room for new excerpts.
    const retryEvidence = [...evidence.slice(0, 3), ...additional.slice(0, 5)];
    const retry = await this.ai.compare({ expectedTitle: title, expectedAuthors: authors, source: 'ebook', evidence: retryEvidence, force });
    evidence.splice(0, evidence.length, ...retryEvidence);
    return retry;
  }

  private async verifyAudioParts(title: string, authors: string[], parts: Array<{ path: string; label: string }>, force = false) {
    const initialIndices = [...new Set([0, Math.floor((parts.length - 1) / 2), parts.length - 1])].filter((index) => index >= 0);
    const sampled = initialIndices.map((index) => parts[index]!);
    const additionalIndices = [...new Set([Math.floor((parts.length - 1) / 4), Math.floor(((parts.length - 1) * 3) / 4)])];
    const additional = additionalIndices.filter((index) => index >= 0 && !initialIndices.includes(index)).map((index) => parts[index]!);
    const allEvidence: Array<{ label: string; text: string }> = [];
    const models: string[] = [];
    const comparisons: ContentVerificationComparison[] = [];
    for (const [index, part] of sampled.entries()) {
      const evidence: Array<{ label: string; text: string }> = [];
      const offsets = index === 0 ? [0, 30, 60, 90] : [0];
      for (const offset of offsets) {
        let transcript: Awaited<ReturnType<AudiobookOpeningTranscriptionService['transcribe']>>;
        try {
          transcript = offset === 0 ? await this.transcription.transcribe(part.path) : await this.transcription.transcribe(part.path, offset);
        } catch (error) {
          if (error instanceof EmptyAudioSampleError) continue;
          throw error;
        }
        models.push(transcript.model);
        if (transcript.transcript.trim())
          evidence.push({
            label:
              sampled.length === 1 && offset === 0
                ? `Opening audio transcript (${transcript.sampleSeconds} seconds)`
                : `Audio transcript: ${part.label} (${offset}–${offset + transcript.sampleSeconds}s)`,
            text: transcript.transcript,
          });
        if (evidence.length === 0) continue;
        const comparison = await this.ai.compare({ expectedTitle: title, expectedAuthors: authors, source: 'audiobook', evidence, force });
        if (this.finalStatus(comparison) !== 'inconclusive' || offset === offsets[offsets.length - 1]) {
          comparisons.push({ ...comparison, status: this.finalStatus(comparison) });
          break;
        }
      }
      allEvidence.push(...evidence);
      if (index === initialIndices.length - 1 && !comparisons.some((result) => result.status === 'match' || result.status === 'mismatch')) {
        sampled.push(...additional);
      }
    }
    // Later parts need not repeat the title, but contradictory identities must not be hidden by a matching opening.
    const selected = comparisons.find((r) => r.status === 'mismatch') ??
      comparisons.find((r) => r.status === 'match') ??
      comparisons[0] ?? {
        status: 'inconclusive' as const,
        detectedTitle: null,
        detectedAuthor: null,
        confidence: 0,
        evidence: null,
        explanation: 'No identifying speech was found.',
      };
    return { ...selected, source: 'audiobook' as const, evidence: allEvidence, models };
  }

  async verifyFile(user: RequestUser, fileId: number, force = true) {
    const result = await this.serializeVerification(() =>
      this.fileLock.withLock(`content-verification-file:${fileId}`, () => this.verifyFileUnlocked(user, fileId, force)),
    );
    if (!result) throw new Error('Full verification returned no result');
    return result;
  }

  /** Healthy structure alone is not evidence of bibliographic identity. */
  async inspectFileIntegrityForSystem(fileId: number) {
    const user = { id: 0, isSuperuser: true } as RequestUser;
    return this.serializeVerification(() =>
      this.fileLock.withLock(`content-verification-file:${fileId}`, () => this.verifyFileUnlocked(user, fileId, false, true)),
    );
  }

  private async serializeVerification<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.verificationTail;
    let release!: () => void;
    this.verificationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async verifyFileUnlocked(user: RequestUser, fileId: number, force: boolean, integrityOnly = false) {
    const file = await this.getAccessibleFile(user, fileId, true);
    const title = file.title?.trim();
    if (!title) throw new BadRequestException('Book metadata must have a title before content can be verified');

    const extension = extname(file.absolutePath).toLowerCase();
    let source: 'ebook' | 'audiobook';
    let evidence: Array<{ label: string; text: string }>;
    let transcriptionModel: string | null = null;
    let integrityIssues: Array<{ label: string; text: string }> = [];
    let audioComparison: Awaited<ReturnType<ContentVerificationService['verifyAudioParts']>> | null = null;

    if (extension === '.epub') {
      source = 'ebook';
      const inspection = await this.logIntegrity('epub', () => extractEpubContentEvidence(file.absolutePath));
      evidence = inspection.documents.map((document) => ({
        label: document.likelyTitlePage ? `Likely title page: ${document.path}` : document.path,
        text: document.text,
      }));
      integrityIssues = (inspection.integrityIssues ?? []).map((text) => ({ label: 'EPUB integrity', text }));
      if (evidence.length === 0 && !integrityIssues.length && !integrityOnly) throw new BadRequestException('No readable XHTML content was found in this EPUB');
    } else if (AUDIO_EXTENSIONS.has(extension)) {
      source = 'audiobook';
      const parts = await this.repository.listAudioParts(file.bookId);
      const selected =
        parts.length > 1 && parts[0]?.path === file.absolutePath
          ? parts.map((part) => ({ path: part.path, label: basename(part.path) }))
          : [{ path: file.absolutePath, label: basename(file.absolutePath) }];
      for (const part of selected) {
        const issue = await this.logIntegrity('audio', () => inspectAudioIntegrity(part.path, this.config.get<string>('audioTools.ffprobePath') || 'ffprobe'));
        if (issue) integrityIssues.push({ label: part.label, text: issue });
      }
      if (integrityIssues.length) {
        evidence = integrityIssues;
      } else if (!integrityOnly) {
        audioComparison = await this.verifyAudioParts(title, file.authors, selected, force);
        transcriptionModel = [...new Set(audioComparison.models)].join(' + ') || null;
        evidence = audioComparison.evidence;
      } else {
        evidence = [];
      }
    } else {
      throw new BadRequestException('Content verification supports EPUB ebooks and common audiobook formats');
    }

    const integrityFailure = integrityIssues.length > 0;
    if (integrityOnly && !integrityFailure) return null;
    if (integrityFailure) evidence = integrityIssues;
    const comparison = integrityFailure
      ? {
          status: 'mismatch' as const,
          detectedTitle: null,
          detectedAuthor: null,
          confidence: 1,
          evidence: null,
          explanation: 'File structural integrity check failed.',
        }
      : (audioComparison ??
        (await this.compareEpubEvidence(file.absolutePath, title, file.authors, evidence, force)));
    const aiModel = this.config.get<string>('contentVerification.aiModel') || 'qwen3.5:4b';
    const identityStatus = comparison.confidence < MIN_VERIFICATION_CONFIDENCE || !comparison.detectedTitle ? 'inconclusive' : comparison.status;
    const status = integrityFailure ? 'mismatch' : identityStatus;
    const identityModel = transcriptionModel ? `${transcriptionModel} + ${aiModel}` : aiModel;
    const model = integrityFailure ? 'structural-integrity' : identityModel;
    const previous = status === 'inconclusive' && !integrityFailure
      ? await this.repository.findResultForFile(fileId)
      : null;
    if (previous && file.fileHash &&
        previous.fileHash === file.fileHash &&
        previous.unitFingerprint === file.unitFingerprint &&
        previous.expectedTitle === title &&
        JSON.stringify(previous.expectedAuthors) === JSON.stringify(file.authors) &&
        previous.reviewStatus !== 'needs_recheck' &&
        previous.reviewStatus !== 'confirmed_mismatch' &&
        (previous.status === 'match' || previous.reviewStatus === 'false_positive')) {
      await this.repository.recordVerificationAttempt(fileId, {
        status, explanation: comparison.explanation, confidence: comparison.confidence,
        detected_title: comparison.detectedTitle, detected_author: comparison.detectedAuthor,
        evidence, model, preserved_previous_result: true,
      });
      return { ...previous, stale: false, explanation: 'Latest recheck was inconclusive; previous verified identity retained. ' + comparison.explanation };
    }
    const result = await this.repository.saveResult({
      bookFileId: file.fileId,
      fileHash: file.fileHash,
      unitFingerprint: file.unitFingerprint,
      source,
      status,
      expectedTitle: title,
      expectedAuthors: file.authors,
      detectedTitle: comparison.detectedTitle,
      detectedAuthor: comparison.detectedAuthor,
      confidence: comparison.confidence,
      evidence,
      explanation: comparison.explanation,
      model,
      verifiedAt: new Date(),
      updatedAt: new Date(),
    });

    return { ...result, stale: false };
  }
  private async getAccessibleFile(user: RequestUser, fileId: number, editable = false) {
    const libraryIds = editable ? await this.libraryService.findEditableLibraryIds(user) : await this.libraryService.findAccessibleLibraryIds(user);
    const file = await this.repository.findFileForVerification(fileId, libraryIds, user.isSuperuser ? undefined : user.contentFilters);
    if (!file) throw new NotFoundException('Book file not found or not accessible');
    return file;
  }
}
