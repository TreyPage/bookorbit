import { Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { ContentVerificationRepository } from './content-verification.repository';
import { probeVerificationProvider, readProviderJson } from './provider-response';
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const OPENING_SAMPLE_SECONDS = 30;
const MAX_AUDIO_SAMPLE_BYTES = 16 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 60_000;

export class EmptyAudioSampleError extends Error {}

const PCM_BYTES_PER_SECOND = 16000 * 2;

/** Frame decoded mono 16 kHz signed 16-bit PCM with exact RIFF lengths. */
export function encodeVerificationWav(pcm: Buffer): Buffer {
  if (pcm.length < PCM_BYTES_PER_SECOND) throw new EmptyAudioSampleError('Audiobook sample contains less than one second of decoded audio');
  if (pcm.length % 2 !== 0 || pcm.length > MAX_AUDIO_SAMPLE_BYTES - 44) throw new Error('Invalid decoded audio sample length');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(PCM_BYTES_PER_SECOND, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export interface OpeningAudioTranscript {
  transcript: string;
  sampleSeconds: number;
  offsetSeconds?: number;
  model: string;
}

/** Extracts only the opening 30 seconds; ffmpeg receives the path as an argument, never via a shell. */
export function extractOpeningAudioSample(
  absolutePath: string,
  ffmpegPath = 'ffmpeg',
  offsetSeconds = 0,
  sampleSeconds = OPENING_SAMPLE_SECONDS,
): Promise<Buffer> {
  if (!isAbsolute(absolutePath)) return Promise.reject(new Error('Audiobook path must be absolute'));

  if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0 || !Number.isFinite(sampleSeconds) || sampleSeconds < 1 || sampleSeconds > 60) {
    return Promise.reject(new Error('Invalid audio sample range'));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        String(offsetSeconds),
        '-i',
        absolutePath,
        '-t',
        String(sampleSeconds),
        '-map',
        '0:a:0',
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        '-f',
        's16le',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error('Opening audio extraction timed out')));
    }, FFMPEG_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_AUDIO_SAMPLE_BYTES) {
        child.kill('SIGKILL');
        finish(() => reject(new Error('Opening audio sample exceeded the size limit')));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf-8').slice(0, 2000 - stderr.length);
    });
    child.once('error', (error) => finish(() => reject(error)));
    child.once('close', (code) => {
      finish(() => {
        if (code !== 0) {
          reject(new Error(`ffmpeg could not extract the opening audio sample: ${stderr.slice(0, 300)}`));
          return;
        }
        const audio = Buffer.concat(chunks);
        try {
          resolve(encodeVerificationWav(audio));
        } catch (error) {
          reject(error);
        }
      });
    });
  });
}

@Injectable()
export class AudiobookOpeningTranscriptionService {
  private readonly logger = new Logger(AudiobookOpeningTranscriptionService.name);
  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly repository?: ContentVerificationRepository,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.config.get<string>('contentVerification.sttBaseUrl'));
  }

  async health() {
    return probeVerificationProvider(
      this.config.get<string>('contentVerification.sttBaseUrl'),
      this.config.get<string>('contentVerification.sttApiKey'),
    );
  }

  async testProvider() {
    if (!this.isConfigured()) return { status: 'not_configured', durationMs: 0 };
    const started = Date.now();
    let audio: Buffer;
    try {
      const { stdout } = await promisify(execFile)('espeak-ng', [
        '--stdout', '-s', '140', 'The lantern archive by Morgan Vale.',
      ], { encoding: 'buffer', timeout: 10_000, maxBuffer: MAX_AUDIO_SAMPLE_BYTES });
      const dir = await mkdtemp(join(tmpdir(), 'verification-diagnostic-'));
      try {
        const path = join(dir, 'sample.wav');
        await writeFile(path, stdout);
        audio = await extractOpeningAudioSample(path, this.config.get<string>('audioTools.ffmpegPath') || 'ffmpeg');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } catch {
      return { status: 'sample_generation_failed', durationMs: Date.now() - started };
    }
    try {
      const transcript = await this.requestTranscript(audio);
      const words: string[] = transcript.toLowerCase().match(/[a-z]+/g) ?? [];
      return {
        status: words.includes('lantern') && words.includes('archive') ? 'passed' : 'unexpected_result',
        durationMs: Date.now() - started,
      };
    } catch (error) {
      return {
        status: error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'failed',
        durationMs: Date.now() - started,
      };
    }
  }

  async transcribe(absolutePath: string, offsetSeconds = 0, sampleSeconds = OPENING_SAMPLE_SECONDS): Promise<OpeningAudioTranscript> {
    const baseUrl = this.config.get<string>('contentVerification.sttBaseUrl')?.replace(/\/$/, '');
    const model = this.config.get<string>('contentVerification.sttModel') || 'Systran/faster-whisper-small';
    if (!baseUrl) throw new ServiceUnavailableException('Audiobook transcription provider is not configured');

    const ffmpegPath = this.config.get<string>('audioTools.ffmpegPath') || 'ffmpeg';
    // Short-lived source lookup avoids decoding an unchanged file again.
    // Include inode and change time as well as modification time and size.
    const sourceKey = async () => {
      const info = await stat(absolutePath, { bigint: true });
      return createHash('sha256').update(JSON.stringify([
        'transcript-source-wav-v1', baseUrl, model, ffmpegPath, absolutePath,
        String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs),
        offsetSeconds, sampleSeconds,
      ])).digest('hex');
    };
    const key = this.repository ? await sourceKey() : null;
    if (key) {
      const hit = await this.repository?.readIdentity<OpeningAudioTranscript>(key);
      if (hit && typeof hit.transcript === 'string' && hit.model === model &&
          hit.offsetSeconds === offsetSeconds && hit.sampleSeconds >= 1 && hit.sampleSeconds <= sampleSeconds &&
          await sourceKey() === key) {
        this.logger.log('[content-verification.stt] source cache hit; extraction skipped');
        return hit;
      }
    }
    const remember = async (transcript: string, duration: number): Promise<OpeningAudioTranscript> => {
      const result = { transcript, sampleSeconds: duration, offsetSeconds, model };
      if (key && await sourceKey() === key) await this.repository?.cacheIdentity(key, result);
      return result;
    };
    const started = Date.now();
    this.logger.log(`[content-verification.stt] extracting sample offsetSeconds=${offsetSeconds} sampleSeconds=${sampleSeconds}`);
    const audio = await extractOpeningAudioSample(absolutePath, ffmpegPath, offsetSeconds, sampleSeconds).catch((error: unknown) => {
      this.logger.warn(
        `[content-verification.stt] extraction failed durationMs=${Date.now() - started} errorType=${error instanceof Error ? error.name : 'Unknown'}`,
      );
      throw error;
    });
    this.logger.log(`[content-verification.stt] extraction completed durationMs=${Date.now() - started} bytes=${audio.length}`);
    const actualSampleSeconds = (audio.length - 44) / PCM_BYTES_PER_SECOND;
    const cacheKey = createHash('sha256').update('wav-pcm-v1\0').update(baseUrl).update('\0').update(model).update('\0').update(audio).digest('hex');
    const cached = await this.repository?.readTranscript(cacheKey);
    if (cached !== undefined && cached !== null) {
      this.logger.log('[content-verification.stt] cache hit');
      return remember(cached, actualSampleSeconds);
    }
    const transcript = await this.requestTranscript(audio);
    await this.repository?.cacheTranscript(cacheKey, transcript);
    return remember(transcript, actualSampleSeconds);
  }

  private async requestTranscript(audio: Buffer): Promise<string> {
    const baseUrl = this.config.get<string>('contentVerification.sttBaseUrl')?.replace(/\/$/, '');
    const model = this.config.get<string>('contentVerification.sttModel') || 'Systran/faster-whisper-small';
    const apiKey = this.config.get<string>('contentVerification.sttApiKey');
    if (!baseUrl) throw new ServiceUnavailableException('Audiobook transcription provider is not configured');
    const form = new FormData();
    form.set('model', model);
    form.set('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), 'opening.wav');

    const requestStarted = Date.now();
    this.logger.log('[content-verification.stt] request started timeoutMs=90000');
    try {
      const response = await fetch(`${baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
        body: form,
        signal: AbortSignal.timeout(90_000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new ServiceUnavailableException(`Audiobook transcription failed (HTTP ${response.status})`);
      }
      const result = (await readProviderJson(response)) as { text?: unknown };
      if (typeof result.text !== 'string') {
        throw new ServiceUnavailableException('Audiobook transcription provider returned an invalid transcript');
      }
      const transcript = result.text.trim().slice(0, 12_000);
      this.logger.log(`[content-verification.stt] completed durationMs=${Date.now() - requestStarted} transcriptChars=${transcript.length}`);
      return transcript;
    } catch (error) {
      this.logger.warn(
        `[content-verification.stt] request failed durationMs=${Date.now() - requestStarted} errorType=${error instanceof Error ? error.name : 'Unknown'}`,
      );
      throw error;
    }
  }
}
