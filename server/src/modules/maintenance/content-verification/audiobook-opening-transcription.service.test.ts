import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';

import { AudiobookOpeningTranscriptionService, encodeVerificationWav, EmptyAudioSampleError, extractOpeningAudioSample } from './audiobook-opening-transcription.service';

describe('AudiobookOpeningTranscriptionService', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ text: 'Dune, by Frank Herbert.' }), { status: 200 })));
  });

  afterEach(() => vi.unstubAllGlobals());

  it('rejects empty and header-sized decoded samples before upload', () => {
    for (const size of [0, 1570, 3453, 31998]) {
      expect(() => encodeVerificationWav(Buffer.alloc(size))).toThrow(EmptyAudioSampleError);
    }
  });

  it('frames decoded audio with exact WAV lengths and format', () => {
    const pcm = Buffer.alloc(960000, 1);
    const wav = encodeVerificationWav(pcm);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt16LE(20)).toBe(1);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(pcm.length);
    expect(wav.subarray(44)).toEqual(pcm);
  });

  it('rejects incomplete PCM frames', () => {
    expect(() => encodeVerificationWav(Buffer.alloc(32001))).toThrow('Invalid decoded audio sample length');
  });

  it('rejects relative audiobook paths before invoking ffmpeg', async () => {
    await expect(extractOpeningAudioSample('relative/book.m4b')).rejects.toThrow('Audiobook path must be absolute');
  });

  it('returns a valid source cache hit without decoding or contacting STT', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'verification-cache-'));
    try {
      const path = join(dir, 'book.m4b');
      await writeFile(path, 'not decodable');
      const hit = { transcript: 'Dune by Frank Herbert', sampleSeconds: 30, offsetSeconds: 0, model: 'test' };
      const repo = { readIdentity: vi.fn().mockResolvedValue(hit) };
      const config = { get: (key: string) => ({
        'contentVerification.sttBaseUrl': 'http://stt/v1',
        'contentVerification.sttModel': 'test',
      } as Record<string, string>)[key] };
      const service = new AudiobookOpeningTranscriptionService(config as never, repo as never);
      await expect(service.transcribe(path)).resolves.toEqual(hit);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not contact a provider for an unconfigured diagnostic', async () => {
    const service = new AudiobookOpeningTranscriptionService({ get: () => undefined } as never);
    await expect(service.testProvider()).resolves.toEqual({ status: 'not_configured', durationMs: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requires an explicitly configured transcription endpoint', async () => {
    const disabled = new AudiobookOpeningTranscriptionService({ get: () => undefined } as never);
    await expect(disabled.transcribe('/books/dune.m4b')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
