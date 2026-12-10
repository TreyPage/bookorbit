import { ContentVerificationSchedulerService } from './content-verification-scheduler.service';

describe('ContentVerificationSchedulerService', () => {
  function setup() {
    const values = new Map<string, string>([
      ['content_verification_schedule', JSON.stringify({ enabled: true, startTime: '01:00', endTime: '06:00', batchSize: 2, delaySeconds: 0 })],
    ]);
    const settings = {
      getValue: vi.fn((key: string) => Promise.resolve(values.get(key))),
      setValue: vi.fn((key: string, value: string) => {
        values.set(key, value);
        return Promise.resolve();
      }),
    };
    const job = { file_id: 7, attempts: 1, claim_token: 'token' };
    const repo = {
      listPendingCandidates: vi.fn().mockResolvedValue([{ fileId: 7 }]),
      listVerificationFileIdsForBooks: vi.fn().mockResolvedValue([7]),
      enqueueAllVerificationJobs: vi.fn().mockResolvedValue(undefined),
      enqueueJobs: vi.fn().mockResolvedValue(undefined),
      recoverJobs: vi.fn().mockResolvedValue(undefined),
      claimJob: vi.fn().mockResolvedValueOnce(job).mockResolvedValue(null),
      finishJob: vi.fn().mockResolvedValue(undefined),
      countPendingCandidates: vi.fn().mockResolvedValue(0),
      jobCounts: vi
        .fn()
        .mockResolvedValue({ matches: 0, mismatches: 0, inconclusive: 0, errors: 0, queued: 0, processing: 0, lastRunAt: null, lastError: null }),
      cancelJobs: vi.fn().mockResolvedValue(undefined),
      retryJobs: vi.fn().mockResolvedValue(undefined),
    };
    const verification = {
      providerHealth: vi.fn().mockResolvedValue({ ai: { healthy: true }, transcription: { healthy: true } }),
      isAiConfigured: vi.fn().mockReturnValue(true),
      verifyFileForSystem: vi.fn().mockResolvedValue({ status: 'match' }),
    };
    return {
      service: new ContentVerificationSchedulerService(
        repo as never,
        verification as never,
        { isConfigured: () => false } as never,
        settings as never,
      ),
      repo,
      verification,
      job,
    };
  }

  it('queues the entire eligible library without bypassing the maintenance window or pause', async () => {
    const { service, repo, verification } = setup();
    await service.pause();
    const status = await service.queueAll();
    expect(repo.enqueueAllVerificationJobs).toHaveBeenCalledWith(false);
    expect(status.paused).toBe(true);
    expect(verification.verifyFileForSystem).not.toHaveBeenCalled();
  });

  it('persists import candidates without processing them', async () => {
    const { service, repo, verification } = setup();
    await service.enqueueBooks([4, 4]);
    expect(repo.enqueueJobs).toHaveBeenCalledWith([7]);
    expect(verification.verifyFileForSystem).not.toHaveBeenCalled();
  });

  it('does not report an interrupted database claim as a live batch', async () => {
    const { service, repo } = setup();
    repo.jobCounts.mockResolvedValueOnce({
      matches: 0, mismatches: 0, inconclusive: 0, errors: 0, queued: 0, processing: 1, lastRunAt: null, lastError: null,
    });
    expect((await service.getStatus()).status).toBe('idle');
  });

  it('records admitted batches but not paused scheduler ticks', async () => {
    const { service } = setup();
    await service.runBatch(true);
    await service.pause();
    await service.runBatch(true);
    expect(await service.getRunHistory()).toEqual([
      expect.objectContaining({ manual: true, status: 'completed', startedAt: expect.any(String), finishedAt: expect.any(String) }),
    ]);
  });

  it('records batch-level failures', async () => {
    const { service, repo } = setup();
    repo.recoverJobs.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(service.runBatch(true)).rejects.toThrow('database unavailable');
    expect(await service.getRunHistory()).toEqual([expect.objectContaining({ status: 'failed' })]);
  });

  it('claims and completes persistent jobs', async () => {
    const { service, repo, job } = setup();
    await service.runBatch(true);
    expect(repo.recoverJobs).toHaveBeenCalledOnce();
    expect(repo.finishJob).toHaveBeenCalledWith(job, 'match');
  });

  it('records provider failures for retry', async () => {
    const { service, repo, verification, job } = setup();
    verification.verifyFileForSystem.mockRejectedValueOnce(new Error('offline'));
    await service.runBatch(true);
    expect(repo.finishJob).toHaveBeenCalledWith(job, 'error', 'offline');
  });

  it('does not start paused work even on manual batch', async () => {
    const { service, repo } = setup();
    await service.pause();
    await service.runBatch(true);
    expect(repo.claimJob).not.toHaveBeenCalled();
    await service.retry();
    expect(repo.retryJobs).toHaveBeenCalledOnce();
  });

  it('claims only once when batches start together', async () => {
    const { service, repo } = setup();
    await Promise.all([service.runBatch(true), service.runBatch(true)]);
    expect(repo.recoverJobs).toHaveBeenCalledOnce();
  });
});
