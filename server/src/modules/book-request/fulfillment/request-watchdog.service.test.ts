import type { BookRequestDownloadRow } from '../../../db/schema';
import { RequestWatchdogService } from './request-watchdog.service';

function makeService(
  byStatus: Record<string, BookRequestDownloadRow[]> = {},
  abandoned: Array<{ id: number; userId: number }> = [],
  stranded: Array<{ id: number }> = [],
) {
  const downloads = {
    findByStatusOlderThan: vi.fn().mockImplementation((statuses: string[]) => Promise.resolve(byStatus[statuses.join(',')] ?? [])),
    findLiveDirectClientKeys: vi.fn().mockResolvedValue([]),
    findActiveDirect: vi.fn().mockResolvedValue([]),
  };
  const fulfillment = { failDownload: vi.fn().mockResolvedValue(true) };
  const requests = {
    findAbandonedSelfServe: vi.fn().mockResolvedValue(abandoned),
    cancelAbandoned: vi.fn().mockResolvedValue(true),
    dismiss: vi.fn().mockResolvedValue(undefined),
    // One batch, then nothing: the sweep loops until a short batch comes back.
    findStrandedSearching: vi.fn().mockResolvedValueOnce(stranded).mockResolvedValue([]),
    updateIf: vi.fn().mockResolvedValue({ id: 1 }),
  };
  const gateway = { emitChanged: vi.fn() };
  const auditEvents = { emit: vi.fn() };
  const direct = { reapStaging: vi.fn().mockResolvedValue(0), resume: vi.fn().mockResolvedValue(true) };
  const automationSettings = { get: vi.fn().mockResolvedValue({ stalledDownloadTimeoutHours: 12 }) };
  const verification = { recoverStagedImport: vi.fn().mockResolvedValue(false) };

  return {
    service: new RequestWatchdogService(
      downloads as never,
      fulfillment as never,
      requests as never,
      gateway as never,
      auditEvents as never,
      direct as never,
      automationSettings as never,
      verification as never,
    ),
    downloads,
    fulfillment,
    requests,
    gateway,
    auditEvents,
    direct,
    automationSettings,
    verification,
  };
}

describe('RequestWatchdogService.sweep', () => {
  it('measures a stalled download from the last time bytes moved', async () => {
    const { service, downloads, automationSettings } = makeService();
    const before = Date.now();
    await service.sweep();
    const after = Date.now();

    expect(automationSettings.get).toHaveBeenCalled();
    const [, cutoff] = downloads.findByStatusOlderThan.mock.calls.find((call) => call[0].includes('queued')) as [string[], Date, string];
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - 12 * 60 * 60 * 1000);
    expect(cutoff.getTime()).toBeLessThanOrEqual(after - 12 * 60 * 60 * 1000);
  });

  it('records a stalled event only when the watchdog successfully fails the download', async () => {
    const row = { id: 11, requestId: 7 } as BookRequestDownloadRow;
    const { service, auditEvents, fulfillment } = makeService({ 'queued,downloading': [row] });

    await service.sweep();

    expect(fulfillment.failDownload).toHaveBeenCalledWith(row, 'The download made no progress for 12 hours');
    expect(auditEvents.emit).toHaveBeenCalledWith(
      'audit.log',
      expect.objectContaining({
        action: 'book_request.stalled',
        resourceId: 7,
        meta: { requestId: 7, downloadId: 11, timeoutHours: 12 },
      }),
    );
  });

  it('falls back to twelve hours when settings cannot be read and still runs the rest of the watchdog', async () => {
    const { service, downloads, automationSettings, requests } = makeService();
    automationSettings.get.mockRejectedValue(new Error('settings store unavailable'));
    const before = Date.now();

    await service.sweep();

    const after = Date.now();
    const [, cutoff] = downloads.findByStatusOlderThan.mock.calls.find((call) => call[0].includes('queued')) as [string[], Date, string];
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - 12 * 60 * 60 * 1000);
    expect(cutoff.getTime()).toBeLessThanOrEqual(after - 12 * 60 * 60 * 1000);
    expect(requests.findStrandedSearching).toHaveBeenCalled();
  });

  it('uses the configured stalled timeout and reports that threshold in the failure reason', async () => {
    const { service, downloads, fulfillment, automationSettings } = makeService({
      'queued,downloading': [{ id: 21 } as BookRequestDownloadRow],
    });
    automationSettings.get.mockResolvedValue({ stalledDownloadTimeoutHours: 6 });
    const before = Date.now();

    await service.sweep();

    const after = Date.now();
    const [, cutoff] = downloads.findByStatusOlderThan.mock.calls.find((call) => call[0].includes('queued')) as [string[], Date, string];
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - 6 * 60 * 60 * 1000);
    expect(cutoff.getTime()).toBeLessThanOrEqual(after - 6 * 60 * 60 * 1000);
    expect(fulfillment.failDownload).toHaveBeenCalledWith({ id: 21 }, 'The download made no progress for 6 hours');
  });

  /**
   * An import's `lastProgressAt` belongs to the download that already finished, so measuring the
   * import from it would make every import look ancient the moment it started.
   */
  it('measures a stuck import from its last state change instead', async () => {
    const { service, downloads } = makeService();
    await service.sweep();

    expect(downloads.findByStatusOlderThan).toHaveBeenCalledWith(['completed', 'importing'], expect.any(Date), 'state-change');
  });

  it('never sweeps a row held for human review', async () => {
    const { service, downloads } = makeService();
    await service.sweep();

    for (const call of downloads.findByStatusOlderThan.mock.calls) {
      expect(call[0]).not.toContain('needs_review');
    }
  });

  it('fails every row it finds, with a reason that says what happened', async () => {
    const { service, fulfillment } = makeService({
      'queued,downloading': [{ id: 11 } as BookRequestDownloadRow, { id: 12 } as BookRequestDownloadRow],
      'completed,importing': [{ id: 13 } as BookRequestDownloadRow],
    });

    await service.sweep();

    expect(fulfillment.failDownload).toHaveBeenCalledTimes(3);
    expect(fulfillment.failDownload).toHaveBeenCalledWith({ id: 11 }, 'The download made no progress for 12 hours');
    expect(fulfillment.failDownload).toHaveBeenCalledWith({ id: 13 }, 'The import did not finish within an hour');
  });

  it('does not fail an import owned by staged verification recovery', async () => {
    const row = { id: 13, status: 'importing', bookDockFileId: 100 } as BookRequestDownloadRow;
    const { service, fulfillment, verification } = makeService({ 'completed,importing': [row] });
    verification.recoverStagedImport.mockResolvedValue(true);
    await service.sweep();
    expect(verification.recoverStagedImport).toHaveBeenCalledWith(row);
    expect(fulfillment.failDownload).not.toHaveBeenCalled();
  });

  it('swallows a sweep failure rather than crashing the scheduler', async () => {
    const { service } = makeService();
    const downloads = { findByStatusOlderThan: vi.fn().mockRejectedValue(new Error('db down')) };
    const broken = new RequestWatchdogService(
      downloads as never,
      { failDownload: vi.fn() } as never,
      {} as never,
      {} as never,
      { emit: vi.fn() } as never,
      {} as never,
      { get: vi.fn().mockResolvedValue({ stalledDownloadTimeoutHours: 12 }) } as never,
      { recoverStagedImport: vi.fn().mockResolvedValue(false) } as never,
    );

    await expect(broken.sweep()).resolves.toBe(true);
    await expect(service.sweep()).resolves.toBe(true);
  });
});

/**
 * `searching` is claimed by a fire-and-forget task that lives only in this process, so nothing
 * outside that task ever clears it: a restart or a throw its handler cannot reach leaves the
 * status without the work, holding the dedupe claim on that book forever.
 */
describe('RequestWatchdogService stranded searches', () => {
  it('returns a request nothing is searching for to approved, so an approver can pick a release', async () => {
    const { service, requests, gateway } = makeService({}, [], [{ id: 7 }]);

    await service.sweep();

    expect(requests.updateIf).toHaveBeenCalledWith(7, ['searching'], { status: 'approved' });
    expect(gateway.emitChanged).toHaveBeenCalled();
  });

  /** Minutes at its very worst, so half an hour is an accident rather than a slow tracker. */
  it('gives a running search half an hour before treating it as stranded', async () => {
    const { service, requests } = makeService();
    const before = Date.now();

    await service.sweep();

    const after = Date.now();
    const [cutoff] = requests.findStrandedSearching.mock.calls[0] as [Date, number];
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - 30 * 60 * 1000);
    expect(cutoff.getTime()).toBeLessThanOrEqual(after - 30 * 60 * 1000);
  });

  /** No in-memory task survives a restart, so every one of these is stranded, however recent. */
  it('reconciles every searching request at boot rather than waiting out the timeout', async () => {
    const { service, requests } = makeService({}, [], [{ id: 7 }]);
    const before = Date.now();

    await service.onApplicationBootstrap();

    const [cutoff] = requests.findStrandedSearching.mock.calls[0] as [Date, number];
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before);
    expect(requests.updateIf).toHaveBeenCalledWith(7, ['searching'], { status: 'approved' });
  });

  /** An automation pass that is genuinely still running keeps whatever it decides. */
  it('leaves a row alone when the conditional write finds it already moved on', async () => {
    const { service, requests, gateway } = makeService({}, [], [{ id: 7 }]);
    requests.updateIf.mockResolvedValue(undefined);

    await service.sweep();

    expect(gateway.emitChanged).not.toHaveBeenCalled();
  });
});

describe('RequestWatchdogService direct-download startup reconciliation', () => {
  it('resumes every active direct attempt before reaping staging', async () => {
    const row = { id: 11, source: 'direct_url', clientKey: 'aaa' } as BookRequestDownloadRow;
    const { service, downloads, direct, fulfillment } = makeService();
    downloads.findActiveDirect.mockResolvedValue([row]);

    await service.onApplicationBootstrap();

    expect(direct.resume).toHaveBeenCalledWith(row);
    expect(direct.resume.mock.invocationCallOrder[0]).toBeLessThan(direct.reapStaging.mock.invocationCallOrder[0]);
    expect(fulfillment.failDownload).not.toHaveBeenCalled();
  });

  it('fails an interrupted attempt immediately when it cannot be resumed safely', async () => {
    const row = { id: 11, source: 'direct_url', clientKey: 'aaa' } as BookRequestDownloadRow;
    const { service, downloads, direct, fulfillment } = makeService();
    downloads.findActiveDirect.mockResolvedValue([row]);
    direct.resume.mockResolvedValue(false);

    await service.onApplicationBootstrap();

    expect(fulfillment.failDownload).toHaveBeenCalledWith(row, 'The interrupted direct download could not be resumed safely');
  });

  it('reaps staging against the attempts that could still read it', async () => {
    const { service, downloads, direct } = makeService();
    downloads.findLiveDirectClientKeys.mockResolvedValue(['aaa', 'bbb']);

    await service.onApplicationBootstrap();

    expect(direct.reapStaging).toHaveBeenCalledWith(new Set(['aaa', 'bbb']));
  });

  /** Neither reconciliation is worth refusing to start over. */
  it('starts anyway when a startup reconciliation fails', async () => {
    const { service, downloads, requests } = makeService();
    // Reset first: the harness queues a one-shot batch that would be consumed before the rejection.
    requests.findStrandedSearching.mockReset().mockRejectedValue(new Error('db down'));
    downloads.findLiveDirectClientKeys.mockRejectedValue(new Error('db down'));

    await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
  });
});

describe('RequestWatchdogService abandoned self-serve sweep', () => {
  /**
   * The failure mode creating the row up front introduces: a live request holds the dedupe claim
   * on its work, so an abandoned one silently subscribes the next asker to a request nobody drives.
   */
  it('cancels a self-serve request nobody picked a release for, and hides it from its owner', async () => {
    const { service, requests, gateway } = makeService({}, [{ id: 7, userId: 3 }]);

    await service.sweep();

    expect(requests.findAbandonedSelfServe).toHaveBeenCalledWith(expect.any(Date), 50);
    expect(requests.cancelAbandoned).toHaveBeenCalledWith(7, expect.stringContaining('No release was picked'), 'ABANDONED');
    expect(requests.dismiss).toHaveBeenCalledWith(7, 3);
    expect(gateway.emitChanged).toHaveBeenCalled();
  });

  /** A cron never reaches the audit interceptor, so the record has to be emitted by hand. */
  it('records the cancellation in the audit log', async () => {
    const { service, auditEvents } = makeService({}, [{ id: 7, userId: 3 }]);

    await service.sweep();

    expect(auditEvents.emit).toHaveBeenCalledWith(
      'audit.log',
      expect.objectContaining({ resourceId: 7, actorUsername: 'system', meta: { requestId: 7, ownerId: 3 } }),
    );
  });

  /** Somebody grabbing between the read and the write wins; the sweep is not allowed to overrule it. */
  it('leaves a row alone when the conditional cancel finds it already moved on', async () => {
    const { service, requests, gateway, auditEvents } = makeService({}, [{ id: 7, userId: 3 }]);
    requests.cancelAbandoned.mockResolvedValue(false);

    await service.sweep();

    expect(requests.dismiss).not.toHaveBeenCalled();
    expect(auditEvents.emit).not.toHaveBeenCalledWith('audit.log', expect.objectContaining({ action: 'book_request.cancel' }));
    expect(gateway.emitChanged).not.toHaveBeenCalled();
  });

  it('does not touch the gateway when there is nothing to sweep', async () => {
    const { service, requests, gateway } = makeService();

    await service.sweep();

    expect(requests.cancelAbandoned).not.toHaveBeenCalled();
    expect(gateway.emitChanged).not.toHaveBeenCalled();
  });
});
