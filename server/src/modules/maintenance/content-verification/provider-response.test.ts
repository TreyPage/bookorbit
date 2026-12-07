import { probeVerificationProvider, readProviderJson } from './provider-response';

describe('verification provider responses', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('bounds provider output', async () => {
    await expect(readProviderJson(new Response('x'.repeat(1024 * 1024 + 1)))).rejects.toThrow('size limit');
  });

  it('rejects invalid JSON', async () => {
    await expect(readProviderJson(new Response('not JSON'))).rejects.toThrow('invalid JSON');
  });

  it('does not mistake an unsupported model listing endpoint for an outage', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    await expect(probeVerificationProvider('http://local/v1')).resolves.toMatchObject({ reachable: true, healthy: null, statusCode: 404 });
  });

  it('reports an unreachable provider without returning its error body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect(probeVerificationProvider('http://local/v1')).resolves.toMatchObject({ configured: true, reachable: false, healthy: false });
  });
});
