import { BadRequestException, Injectable, Logger } from '@nestjs/common';

import { SystemCron } from '../../../common/decorators/system-cron.decorator';
import { sanitizeLogValue } from '../../../common/utils/log-sanitize.utils';
import { SYSTEM_TIME_ZONE } from '../../../common/utils/timezone.utils';
import { AppSettingsService } from '../../app-settings/app-settings.service';
import { AudiobookOpeningTranscriptionService } from './audiobook-opening-transcription.service';
import { ContentVerificationRepository } from './content-verification.repository';
import { ContentVerificationService } from './content-verification.service';

const HISTORY_KEY = 'content_verification_batch_history';
const HISTORY_LIMIT = 50;
export interface VerificationBatchRun {
  startedAt: string;
  finishedAt: string;
  manual: boolean;
  status: 'completed' | 'failed';
}

const SETTINGS_KEY = 'content_verification_schedule';
const DEFAULT_SCHEDULE: ContentVerificationSchedule = {
  enabled: true,
  startTime: '01:00',
  endTime: '06:00',
  batchSize: 3,
  delaySeconds: 30,
};
const MIN_BATCH_SIZE = 1;
const MAX_BATCH_SIZE = 25;
const MIN_DELAY_SECONDS = 0;
const MAX_DELAY_SECONDS = 3600;

export interface ContentVerificationSchedule {
  enabled: boolean;
  startTime: string;
  endTime: string;
  batchSize: number;
  delaySeconds: number;
}

export interface ContentVerificationJobStatus {
  status: 'idle' | 'running' | 'waiting_for_provider';
  processed: number;
  matches: number;
  mismatches: number;
  inconclusive: number;
  errors: number;
  lastRunAt: string | null;
  lastError: string | null;
  queued: number;
  processing: number;
  paused: boolean;
  pending: number;
  total: number;
}

/**
 * Import events only enqueue candidates. Scheduled work is admitted during the configured
 * maintenance window, in bounded batches, and stops starting new files as soon as the window ends.
 * A manual "run batch" is an explicit operator override, but still uses the same bounded batch.
 */
@Injectable()
export class ContentVerificationSchedulerService {
  private readonly logger = new Logger(ContentVerificationSchedulerService.name);
  private running = false;
  private pauseRequested = false;
  private providerUnavailable = false;
  private integrityCursor = 0;

  constructor(
    private readonly repository: ContentVerificationRepository,
    private readonly verification: ContentVerificationService,
    private readonly transcription: AudiobookOpeningTranscriptionService,
    private readonly appSettings: AppSettingsService,
  ) {}

  async getStatus(): Promise<ContentVerificationJobStatus> {
    const [counts, pending] = await Promise.all([
      this.repository.jobCounts(),
      this.repository.countPendingCandidates(this.transcription.isConfigured()),
    ]);
    const paused = this.pauseRequested || (await this.appSettings.getValue('content_verification_paused')) === 'true';
    return {
      ...counts,
      paused,
      pending,
      total: counts.matches + counts.mismatches + counts.inconclusive + counts.errors + counts.queued + counts.processing + pending,
      processed: counts.matches + counts.mismatches + counts.inconclusive + counts.errors,
      status:
        this.running
          ? 'running'
          : this.verification.isAiConfigured() && !this.providerUnavailable
            ? 'idle'
            : 'waiting_for_provider',
    };
  }

  async pause(): Promise<ContentVerificationJobStatus> {
    this.pauseRequested = true;
    await this.appSettings.setValue('content_verification_paused', 'true');
    return this.getStatus();
  }

  async resume(): Promise<ContentVerificationJobStatus> {
    await this.appSettings.setValue('content_verification_paused', 'false');
    this.pauseRequested = false;
    return this.getStatus();
  }

  async cancel(): Promise<ContentVerificationJobStatus> {
    await this.pause();
    await this.repository.cancelJobs();
    return this.getStatus();
  }

  async retry(): Promise<ContentVerificationJobStatus> {
    await this.repository.retryJobs();
    return this.resume();
  }

  async getSchedule(): Promise<ContentVerificationSchedule> {
    const raw = await this.appSettings.getValue(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SCHEDULE };
    try {
      return normalizeSchedule(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_SCHEDULE };
    }
  }

  async updateSchedule(input: Partial<ContentVerificationSchedule>): Promise<ContentVerificationSchedule> {
    const next = normalizeSchedule({ ...(await this.getSchedule()), ...input });
    await this.appSettings.setValue(SETTINGS_KEY, JSON.stringify(next));
    return next;
  }

  async enqueueBooks(bookIds: number[]): Promise<void> {
    if (bookIds.length === 0) return;
    try {
      const fileIds = await this.repository.listVerificationFileIdsForBooks([...new Set(bookIds)], this.transcription.isConfigured());
      await this.repository.enqueueJobs(fileIds);
    } catch (error) {
      this.logger.warn(sanitizeLogValue(error instanceof Error ? error.message : String(error)));
    }
  }

  async queueAll(): Promise<ContentVerificationJobStatus> {
    await this.repository.enqueueAllVerificationJobs(this.transcription.isConfigured());
    return this.getStatus();
  }

  async startBatch(): Promise<ContentVerificationJobStatus> {
    if (!this.running)
      void this.runBatch(true).catch((error: unknown) => {
        this.logger.error(sanitizeLogValue(error instanceof Error ? error.message : String(error)));
      });
    return this.getStatus();
  }

  @SystemCron('0 * * * * *')
  async runScheduledBatch(): Promise<void> {
    await this.runBatch(false);
  }

  async getRunHistory(): Promise<VerificationBatchRun[]> {
    const raw = await this.appSettings.getValue(HISTORY_KEY);
    try {
      const parsed: unknown = JSON.parse(raw ?? '[]');
      return Array.isArray(parsed) ? parsed.slice(0, HISTORY_LIMIT) : [];
    } catch {
      return [];
    }
  }

  private async recordRun(run: VerificationBatchRun): Promise<void> {
    try {
      const history = await this.getRunHistory();
      await this.appSettings.setValue(HISTORY_KEY, JSON.stringify([run, ...history].slice(0, HISTORY_LIMIT)));
    } catch {
      this.logger.warn('[content-verification.background] could not persist batch history');
    }
  }

  async runBatch(manual = false): Promise<ContentVerificationJobStatus> {
    if (this.running) return this.getStatus();
    this.running = true;
    const startedAt = new Date().toISOString();
    let admitted = false;
    let status: VerificationBatchRun['status'] = 'completed';
    try {
      if (!(await this.shouldStop(manual))) {
        admitted = true;
        await this.processBatch(manual);
      }
    } catch (error) {
      status = 'failed';
      admitted = true;
      throw error;
    } finally {
      if (admitted) await this.recordRun({ startedAt, finishedAt: new Date().toISOString(), manual, status });
      this.running = false;
    }
    return this.getStatus();
  }

  private async processBatch(manual: boolean): Promise<void> {
    await this.repository.recoverJobs();
    const schedule = await this.getSchedule();
    if (await this.shouldStop(manual)) return;
    if (!this.verification.isAiConfigured()) {
      await this.runIntegrityBatch(manual, schedule);
      return;
    }
    this.logger.log('[content-verification.background] checking provider health');
    const health = await this.verification.providerHealth();
    this.providerUnavailable = health.ai.healthy === false;
    if (this.providerUnavailable) {
      this.logger.warn('[content-verification.background] AI provider unhealthy; checking structure only');
      await this.runIntegrityBatch(manual, schedule);
      return;
    }
    const includeAudio = this.transcription.isConfigured() && health.transcription.healthy !== false;
    const candidates = await this.repository.listPendingCandidates(0, schedule.batchSize, includeAudio);
    await this.repository.enqueueJobs(candidates.map((item) => item.fileId));
    if (manual || candidates.length) {
      this.logger.log(
        `[content-verification.background] batch started manual=${manual} candidates=${candidates.length} includeAudio=${includeAudio}`,
      );
    }
    for (let i = 0; i < schedule.batchSize; i++) {
      if (i > 0 && schedule.delaySeconds > 0) await delay(schedule.delaySeconds * 1000);
      if (await this.shouldStop(manual)) break;
      const job = await this.repository.claimJob(includeAudio);
      if (!job) break;
      const started = Date.now();
      this.logger.log(`[content-verification.background] fileId=${job.file_id} attempt=${job.attempts} started`);
      const heartbeat = setInterval(() => {
        void this.repository.renewJob(job).catch((error: unknown) => {
          this.logger.warn(sanitizeLogValue(error instanceof Error ? error.message : String(error)));
        });
      }, 60_000);
      heartbeat.unref?.();
      try {
        const result = await this.verification.verifyFileForSystem(job.file_id);
        await this.repository.finishJob(job, result.status);
        this.logger.log(`[content-verification.background] fileId=${job.file_id} status=${result.status} durationMs=${Date.now() - started}`);
      } catch (error) {
        const message = sanitizeLogValue(error instanceof Error ? error.message : String(error)).slice(0, 500);
        await this.repository.finishJob(job, 'error', message);
        this.logger.warn(
          `[content-verification.background] fileId=${job.file_id} attempt=${job.attempts} durationMs=${Date.now() - started} error="${message}"`,
        );
      } finally {
        clearInterval(heartbeat);
      }
    }
  }

  private async runIntegrityBatch(manual: boolean, schedule: ContentVerificationSchedule): Promise<void> {
    const candidates = await this.repository.listPendingCandidates(this.integrityCursor, schedule.batchSize, true);
    if (!candidates.length) {
      this.integrityCursor = 0;
      return;
    }
    for (const [index, candidate] of candidates.entries()) {
      if (index > 0 && schedule.delaySeconds > 0) await delay(schedule.delaySeconds * 1000);
      if (await this.shouldStop(manual)) break;
      const started = Date.now();
      try {
        const result = await this.verification.inspectFileIntegrityForSystem(candidate.fileId);
        this.logger.log(`[content-verification.integrity-only] fileId=${candidate.fileId} status=${result?.status ?? 'no_confirmed_damage'} durationMs=${Date.now() - started}`);
      } catch (error) {
        const message = sanitizeLogValue(error instanceof Error ? error.message : String(error)).slice(0, 500);
        this.logger.warn(`[content-verification.integrity-only] fileId=${candidate.fileId} error="${message}"`);
      }
      this.integrityCursor = candidate.fileId;
    }
  }

  private async shouldStop(manual: boolean): Promise<boolean> {
    if (this.pauseRequested || (await this.appSettings.getValue('content_verification_paused')) === 'true') return true;
    if (manual) return false;
    const schedule = await this.getSchedule();
    return !schedule.enabled || !isWithinMaintenanceWindow(schedule);
  }
}

function normalizeSchedule(value: unknown): ContentVerificationSchedule {
  if (typeof value !== 'object' || value === null) throw new BadRequestException('Content verification schedule must be an object');
  const candidate = value as Partial<ContentVerificationSchedule>;
  const startTime = candidate.startTime ?? DEFAULT_SCHEDULE.startTime;
  const endTime = candidate.endTime ?? DEFAULT_SCHEDULE.endTime;
  const batchSize = candidate.batchSize ?? DEFAULT_SCHEDULE.batchSize;
  const delaySeconds = candidate.delaySeconds ?? DEFAULT_SCHEDULE.delaySeconds;
  if (typeof candidate.enabled !== 'boolean') throw new BadRequestException('Schedule enabled must be a boolean');
  if (!isClockTime(startTime) || !isClockTime(endTime) || startTime === endTime) {
    throw new BadRequestException('Maintenance window must use valid, different HH:MM start and end times');
  }
  if (!Number.isInteger(batchSize) || batchSize < MIN_BATCH_SIZE || batchSize > MAX_BATCH_SIZE) {
    throw new BadRequestException(`Batch size must be between ${MIN_BATCH_SIZE} and ${MAX_BATCH_SIZE}`);
  }
  if (!Number.isInteger(delaySeconds) || delaySeconds < MIN_DELAY_SECONDS || delaySeconds > MAX_DELAY_SECONDS) {
    throw new BadRequestException(`Delay must be between ${MIN_DELAY_SECONDS} and ${MAX_DELAY_SECONDS} seconds`);
  }
  return { enabled: candidate.enabled, startTime, endTime, batchSize, delaySeconds };
}

function isClockTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function isWithinMaintenanceWindow(schedule: ContentVerificationSchedule, now = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: SYSTEM_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0);
  const current = hour * 60 + minute;
  const start = clockMinutes(schedule.startTime);
  const end = clockMinutes(schedule.endTime);
  return start < end ? current >= start && current < end : current >= start || current < end;
}

function clockMinutes(value: string): number {
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
