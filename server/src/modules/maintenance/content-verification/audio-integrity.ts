import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function inspectAudioProbe(value: unknown): string | null {
  const probe = value as { streams?: Array<{ codec_type?: string; duration?: string }>; format?: { duration?: string } } | null;
  if (!probe || !Array.isArray(probe.streams)) throw new Error('Invalid audio probe response');
  const audio = probe.streams.filter((stream) => stream.codec_type === 'audio');
  if (!audio.length) return 'No audio stream found';
  const durations = [probe.format?.duration, ...audio.map((stream) => stream.duration)].map(Number);
  if (durations.some((duration) => Number.isFinite(duration) && duration > 0)) return null;
  if (durations.some((duration) => duration === 0)) return 'Audio duration is zero';
  return null;
}

/** Probe each part without decoding the entire audiobook or contacting an AI provider. */
export async function inspectAudioIntegrity(path: string, binary = 'ffprobe'): Promise<string | null> {
  try {
    const { stdout } = await exec(binary, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', '-i', path], {
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    return inspectAudioProbe(JSON.parse(stdout));
  } catch (error) {
    const failure = error as { code?: unknown; killed?: boolean; signal?: unknown };
    if (typeof failure.code === 'number' && !failure.killed && !failure.signal) return 'Audio container could not be read';
    throw error;
  }
}
