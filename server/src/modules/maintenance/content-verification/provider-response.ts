import { ServiceUnavailableException } from '@nestjs/common';

const MAX_PROVIDER_RESPONSE_BYTES = 1024 * 1024;

export async function readProviderJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ServiceUnavailableException('AI provider returned an empty response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PROVIDER_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new ServiceUnavailableException('AI provider response exceeded the size limit');
      }
      chunks.push(value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
    } catch {
      throw new ServiceUnavailableException('AI provider returned invalid JSON');
    }
  } finally {
    reader.releaseLock();
  }
}

export interface VerificationProviderHealth {
  configured: boolean;
  reachable: boolean;
  healthy: boolean | null;
  statusCode: number | null;
  checkedAt: string;
}

/** /models is optional for compatible providers; 404/405 is unknown, not an outage. */
export async function probeVerificationProvider(baseUrl?: string, apiKey?: string): Promise<VerificationProviderHealth> {
  const checkedAt = new Date().toISOString();
  if (!baseUrl) return { configured: false, reachable: false, healthy: false, statusCode: null, checkedAt };
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel().catch(() => undefined);
    return {
      configured: true,
      reachable: true,
      healthy: response.status === 404 || response.status === 405 ? null : response.ok,
      statusCode: response.status,
      checkedAt,
    };
  } catch {
    return { configured: true, reachable: false, healthy: false, statusCode: null, checkedAt };
  }
}
