import * as mockContext from '../mocks/context';
import * as mockApi from '../mocks/api/clientApi';
import * as mockNative from '../mocks/native/bundleDropNative';
import * as mockFs from '../mocks/native/fs';

jest.mock('../../context', () => mockContext);
jest.mock('../../native/fs', () => mockFs);
jest.mock('../../api/clientApi', () => mockApi);
jest.mock('../../native/bundleDropNative', () => mockNative);
jest.mock('../../fs/installId', () => ({
  getOrCreateInstallId: async () =>
    mockFs.getMockFile('/mock/doc/bundle-drop/install-id.txt')?.trim() || 'new-install',
}));

const { setMockConfig } = mockContext;
const { mockReportInstalled, mockReportLocalRollback } = mockApi;
const { mockGetDownloadedBundlePathNative } = mockNative;
const { mockReadFile, mockWriteFile, readMockJson, setMockFile } = mockFs;

const BUNDLE_INFO_PATH = '/mock/doc/bundle-info.json';
const INSTALL_ID_PATH = '/mock/doc/bundle-drop/install-id.txt';
const USER_PROPERTIES_PATH = '/mock/doc/bundle-drop/user-properties.json';
const HISTORY_PATH = '/mock/doc/bundle-drop/installed-report-history.json';

describe('manager/reporting', () => {
  let reportInstalledIfReady: typeof import('../../manager/reporting')['reportInstalledIfReady'];
  let reportLocalRollback: typeof import('../../manager/reporting')['reportLocalRollback'];
  let initializeBundleDropRuntime: typeof import('../../runtime/initState')['initializeBundleDropRuntime'];
  let readBundleInfo: typeof import('../../bundleInfo')['readBundleInfo'];
  let reconcileAppliedBundleOnLaunch: typeof import('../../manager/updateState')['reconcileAppliedBundleOnLaunch'];
  beforeEach(() => {
    jest.isolateModules(() => {
      ({ reportInstalledIfReady, reportLocalRollback } = require('../../manager/reporting'));
      ({ initializeBundleDropRuntime } = require('../../runtime/initState'));
      ({ readBundleInfo } = require('../../bundleInfo'));
      ({ reconcileAppliedBundleOnLaunch } = require('../../manager/updateState'));
    });
  });

  it('keeps install-report history across embedded recovery and a later explicit reinstall', async () => {
    setMockFile(INSTALL_ID_PATH, 'same-install');
    setMockFile(BUNDLE_INFO_PATH, JSON.stringify({ hash: 'reinstalled', channelName: 'General', pendingApply: false }));
    mockReportInstalled.mockResolvedValue({ data: undefined } as never);
    await reportInstalledIfReady({ hasBundle: true, info: await readBundleInfo() });

    await expect(reconcileAppliedBundleOnLaunch({ bundlePath: null })).resolves.toBeNull();
    await expect(readBundleInfo()).resolves.toBeNull();
    setMockFile(BUNDLE_INFO_PATH, JSON.stringify({ hash: 'reinstalled', pendingApply: false }));
    await reportInstalledIfReady({ hasBundle: true, info: await readBundleInfo() });
    await reportInstalledIfReady({ hasBundle: true, info: await readBundleInfo() });
    expect(mockReportInstalled).toHaveBeenCalledTimes(1);
  });

  it('migrates legacy history before embedded recovery without reporting a stale installed bundle', async () => {
    setMockFile(INSTALL_ID_PATH, 'legacy-install');
    setMockFile(BUNDLE_INFO_PATH, JSON.stringify({
      hash: 'previous', installedReportedHashes: ['legacy-target'], lastInstalledReportedHash: 'previous',
    }));
    await expect(reconcileAppliedBundleOnLaunch({ bundlePath: null })).resolves.toBeNull();
    await expect(readBundleInfo()).resolves.toBeNull();
    await reportInstalledIfReady({ hasBundle: true, info: { hash: 'legacy-target' } });
    await reportInstalledIfReady({ hasBundle: true, info: { hash: 'previous' } });
    expect(mockReportInstalled).not.toHaveBeenCalled();
  });

  it('preserves a completed report when embedded recovery deletes metadata during the HTTP request', async () => {
    setMockFile(INSTALL_ID_PATH, 'install-race');
    setMockFile(BUNDLE_INFO_PATH, JSON.stringify({ hash: 'race-target', channelName: 'General' }));
    mockReportInstalled.mockImplementationOnce(async () => {
      await reconcileAppliedBundleOnLaunch({ bundlePath: null });
      return { data: undefined } as never;
    });
    await reportInstalledIfReady({ hasBundle: true, info: await readBundleInfo() });
    await expect(readBundleInfo()).resolves.toBeNull();
    await reportInstalledIfReady({ hasBundle: true, info: { hash: 'race-target' } });
    expect(mockReportInstalled).toHaveBeenCalledTimes(1);
  });

  it('keeps concurrent reports for different targets in durable history', async () => {
    setMockFile(INSTALL_ID_PATH, 'parallel-install');
    mockReportInstalled.mockResolvedValue({ data: undefined } as never);
    await Promise.all(['a', 'b'].map(hash =>
      reportInstalledIfReady({ hasBundle: true, info: { hash, channelName: 'General' } }),
    ));
    expect(readMockJson(HISTORY_PATH)).toEqual(expect.objectContaining({ hashes: ['a', 'b'] }));
    await Promise.all(['a', 'b'].map(hash =>
      reportInstalledIfReady({ hasBundle: true, info: { hash } }),
    ));
    expect(mockReportInstalled).toHaveBeenCalledTimes(2);
  });

  it('retries a failed report without prematurely marking the target as reported', async () => {
    setMockFile(INSTALL_ID_PATH, 'retry-install');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockReportInstalled.mockRejectedValueOnce(new Error('offline'));
    await reportInstalledIfReady({ hasBundle: true, info: { hash: 'retry', channelName: 'General' } });
    expect(readMockJson(HISTORY_PATH)).toEqual(expect.objectContaining({ hashes: [] }));
    mockReportInstalled.mockResolvedValue({ data: undefined } as never);
    await reportInstalledIfReady({ hasBundle: true, info: { hash: 'retry' } });
    expect(mockReportInstalled).toHaveBeenCalledTimes(2);
    expect(readMockJson(HISTORY_PATH)).toEqual(expect.objectContaining({ hashes: ['retry'] }));
    warn.mockRestore();
  });

  it('does not block embedded recovery on a history write failure', async () => {
    setMockFile(INSTALL_ID_PATH, 'unwritable-install');
    setMockFile(BUNDLE_INFO_PATH, JSON.stringify({ hash: 'old', installedReportedHashes: ['old'] }));
    mockWriteFile.mockRejectedValueOnce(new Error('disk full'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(reconcileAppliedBundleOnLaunch({ bundlePath: null })).resolves.toBeNull();
    await expect(readBundleInfo()).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith('⚠️ Failed to preserve install-report history:', expect.any(Error));
    expect(mockReportInstalled).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('retries after a pre-report history write failure without sending an unrecorded request', async () => {
    setMockFile(INSTALL_ID_PATH, 'write-retry');
    mockWriteFile.mockRejectedValueOnce(new Error('disk full'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await reportInstalledIfReady({ hasBundle: true, info: { hash: 'write-retry', channelName: 'General' } });
    expect(mockReportInstalled).not.toHaveBeenCalled();
    mockReportInstalled.mockResolvedValue({ data: undefined } as never);
    await reportInstalledIfReady({ hasBundle: true, info: { hash: 'write-retry', channelName: 'General' } });
    expect(mockReportInstalled).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('skips reporting when the bundle is missing, pending, not active, or already reported', async () => {
    await reportInstalledIfReady({ hasBundle: true, info: null });
    await reportInstalledIfReady({
      hasBundle: true,
      info: { hash: 'hash-1', pendingApply: true },
    });
    await reportInstalledIfReady({
      hasBundle: false,
      info: { hash: 'hash-1', pendingApply: false },
    });
    await reportInstalledIfReady({
      hasBundle: true,
      info: {
        hash: 'hash-1',
        pendingApply: false,
        lastInstalledReportedHash: 'hash-1',
      },
    });
    await reportInstalledIfReady({
      hasBundle: true,
      info: {
        hash: 'hash-1',
        pendingApply: false,
        installedReportedHashes: ['hash-1'],
      },
    });

    expect(mockReportInstalled).not.toHaveBeenCalled();
  });

  it('captures a channel before attempting an offline report and restores it for the recovered hash', async () => {
    const hash = 'a'.repeat(64);
    const failedHash = 'b'.repeat(64);
    const bundlePath = `/mock/doc/bundle-drop/bundles/${hash}/main.jsbundle`;
    const info = { hash, channelName: 'Healthy original channel' };
    setMockFile(INSTALL_ID_PATH, 'recovery-install');
    mockReportInstalled.mockImplementationOnce(async () => {
      expect(readMockJson(HISTORY_PATH)).toMatchObject({ hashes: [], channels: [info] });
      throw new Error('offline');
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await reportInstalledIfReady({ hasBundle: true, info });
      expect(mockReportInstalled).toHaveBeenCalledTimes(1);
      expect(readMockJson(HISTORY_PATH)).toMatchObject({ hashes: [], channels: [info] });
      initializeBundleDropRuntime({ environment: 'production', channelName: 'Current session' });
      const failedInfo = { hash: failedHash, channelName: 'Failed channel' };
      setMockFile(BUNDLE_INFO_PATH, JSON.stringify(failedInfo));
      mockReportInstalled.mockResolvedValue({ data: undefined } as never);

      const recovered = await reconcileAppliedBundleOnLaunch({ currentHash: hash, bundlePath });
      expect(recovered).toMatchObject(info);
      expect(await readBundleInfo()).toMatchObject(info);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mockReportInstalled).toHaveBeenCalledTimes(2);
      expect(mockReportInstalled).toHaveBeenLastCalledWith('bundle-drop-app', hash, expect.objectContaining({
        channelName: 'Healthy original channel', installId: 'recovery-install',
      }));
      expect(readMockJson(HISTORY_PATH)).toMatchObject({ hashes: [hash], channels: [info] });
      await reportInstalledIfReady({ hasBundle: true, info: recovered });
      expect(mockReportInstalled).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('records the original channel when a legacy acknowledgement already suppresses the report', async () => {
    const info = { hash: 'acknowledged', channelName: 'Original' };
    await reportInstalledIfReady({ hasBundle: true, info: { ...info, lastInstalledReportedHash: info.hash } });

    expect(mockReportInstalled).not.toHaveBeenCalled();
    expect(readMockJson(HISTORY_PATH)).toMatchObject({ hashes: [info.hash], channels: [info] });
  });

  it.each([undefined, '   ', 123])('skips unassigned or malformed legacy channel %p', async channelName => {
    initializeBundleDropRuntime({ environment: 'production', channelName: 'Current session' });
    setMockFile(BUNDLE_INFO_PATH, JSON.stringify({ hash: 'legacy-hash', channelName }));
    await reportInstalledIfReady({ hasBundle: true, info: await readBundleInfo() });

    expect(mockReportInstalled).not.toHaveBeenCalled();
    expect(readMockJson(HISTORY_PATH)).not.toHaveProperty('channels');
  });

  it('recovers legacy metadata without borrowing the failed channel when attribution cannot be read', async () => {
    setMockFile(HISTORY_PATH, JSON.stringify({ scope: 'legacy', hashes: [] }));
    mockReadFile.mockRejectedValueOnce(new Error('storage unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const recovered = await reconcileAppliedBundleOnLaunch({
        currentHash: 'stable-hash', bundlePath: '/bundles/stable-hash/main.jsbundle',
        bundleInfo: { hash: 'failed', channelName: 'Failed channel' },
      });
      expect(recovered?.channelName).toBeUndefined();
      expect(warn).toHaveBeenCalledWith('⚠️ Failed to read install-report channel:', expect.any(Error));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mockReportInstalled).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('reports the installed bundle with install id and user properties, then marks it as reported', async () => {
    setMockConfig({
      project: {
        name: 'Bundle Drop',
        slug: 'bundle-drop-app',
        apiKey: 'test-api-key',
      },
    });
    setMockFile(
      BUNDLE_INFO_PATH,
      JSON.stringify({
        hash: 'hash-2',
        channelName: 'General',
        platform: 'android',
        pendingApply: false,
        runtimeVersion: '2.0.0',
        installedReportedHashes: ['hash-old'],
      })
    );
    setMockFile(INSTALL_ID_PATH, 'install-xyz');
    setMockFile(
      USER_PROPERTIES_PATH,
      JSON.stringify({
        properties: {
          tier: 'beta',
          age: 33,
          preview: true,
        },
      })
    );
    mockGetDownloadedBundlePathNative.mockResolvedValue('/mock/doc/bundle-drop/bundles/hash-2/main.jsbundle');
    mockReportInstalled.mockResolvedValue({ data: undefined } as never);

    await reportInstalledIfReady();

    expect(mockReportInstalled).toHaveBeenCalledWith('bundle-drop-app', 'hash-2', {
      channelName: 'General',
      platform: 'android',
      installId: 'install-xyz',
      runtimeVersion: '2.0.0',
      environment: null,
      userProperties: {
        tier: 'beta',
        age: 33,
        preview: true,
      },
    });
    expect(readMockJson(HISTORY_PATH)).toMatchObject({ hashes: ['hash-old', 'hash-2'] });
  });

  it('dedupes concurrent installed reports for the same bundle hash', async () => {
    setMockFile(
      BUNDLE_INFO_PATH,
      JSON.stringify({
        hash: 'hash-concurrent',
        channelName: 'General',
        platform: 'android',
        pendingApply: false,
      }),
    );
    setMockFile(INSTALL_ID_PATH, 'install-concurrent');
    mockGetDownloadedBundlePathNative.mockResolvedValue('/mock/doc/bundle-drop/bundles/hash-concurrent/main.jsbundle');

    let finishReport: ((value: { data: undefined }) => void) | undefined;
    let markReportStarted: (() => void) | undefined;
    const reportStarted = new Promise<void>(resolve => {
      markReportStarted = resolve;
    });
    mockReportInstalled.mockImplementationOnce(
      () => new Promise(resolve => {
        finishReport = resolve;
        markReportStarted?.();
      }) as never,
    );

    const firstReport = reportInstalledIfReady();
    await reportStarted;
    const secondReport = reportInstalledIfReady();
    finishReport?.({ data: undefined });
    await Promise.all([firstReport, secondReport]);

    expect(mockReportInstalled).toHaveBeenCalledTimes(1);
    expect(readMockJson(HISTORY_PATH)).toMatchObject({ hashes: ['hash-concurrent'] });
  });

  it('does not overwrite the report marker when active metadata changes during reporting', async () => {
    setMockConfig({
      project: {
        name: 'Bundle Drop',
        slug: 'bundle-drop-app',
        apiKey: 'test-api-key',
      },
    });
    setMockFile(
      BUNDLE_INFO_PATH,
      JSON.stringify({
        hash: 'hash-candidate',
        channelName: 'General',
        platform: 'ios',
        pendingApply: false,
      }),
    );
    setMockFile(INSTALL_ID_PATH, 'install-race');
    mockGetDownloadedBundlePathNative.mockResolvedValue('/mock/doc/bundle-drop/bundles/hash-candidate/main.jsbundle');
    mockReportInstalled.mockImplementationOnce(async () => {
      setMockFile(
        BUNDLE_INFO_PATH,
        JSON.stringify({
          hash: 'hash-previous',
          channelName: 'General',
          platform: 'ios',
          pendingApply: false,
          lastInstalledReportedHash: 'hash-previous',
        }),
      );
      return { data: undefined } as never;
    });

    await reportInstalledIfReady();

    expect(mockReportInstalled).toHaveBeenCalledWith('bundle-drop-app', 'hash-candidate', {
      channelName: 'General',
      platform: 'ios',
      installId: 'install-race',
      runtimeVersion: '1.0.0',
      environment: null,
      userProperties: undefined,
    });
    expect(readMockJson(BUNDLE_INFO_PATH)).toEqual(
      expect.objectContaining({
        hash: 'hash-previous',
        lastInstalledReportedHash: 'hash-previous',
      }),
    );
    expect(readMockJson(HISTORY_PATH)).toMatchObject({ hashes: ['hash-candidate'] });
  });

  it('falls back to the runtime version from context and swallows report errors', async () => {
    setMockConfig({
      runtimeVersion: {
        ios: '3.0.0',
        android: '3.1.0',
      },
    });
    setMockFile(
      BUNDLE_INFO_PATH,
      JSON.stringify({
        hash: 'hash-3',
        channelName: 'Beta',
        platform: 'android',
        pendingApply: false,
      })
    );
    setMockFile(INSTALL_ID_PATH, 'install-runtime-fallback');
    mockGetDownloadedBundlePathNative.mockResolvedValue('/mock/doc/bundle-drop/bundles/hash-3/main.jsbundle');

    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockReportInstalled.mockRejectedValue(new Error('report failed'));

    await reportInstalledIfReady();

    expect(mockReportInstalled).toHaveBeenCalledWith('bundle-drop-app', 'hash-3', {
      channelName: 'Beta',
      platform: 'android',
      installId: 'install-runtime-fallback',
      runtimeVersion: '3.1.0',
      environment: null,
      userProperties: undefined,
    });
    expect(consoleSpy).toHaveBeenCalled();
    expect(readMockJson(BUNDLE_INFO_PATH)).toEqual(
      expect.not.objectContaining({
        lastInstalledReportedHash: 'hash-3',
      })
    );
  });

  it('reports a null runtime version and logs raw non-Error failures', async () => {
    const contextModule = require('../mocks/context') as typeof import('../mocks/context') & {
      runtimeVersion?: string;
    };
    setMockConfig({
      runtimeVersion: undefined,
      project: {
        name: 'Bundle Drop',
        slug: 'bundle-drop-app',
      },
    });
    contextModule.runtimeVersion = undefined;
    setMockFile(INSTALL_ID_PATH, 'install-null-runtime');
    mockReportInstalled.mockRejectedValue(null);
    const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await reportInstalledIfReady({
      hasBundle: true,
      info: {
        hash: 'hash-raw-error',
        channelName: 'General',
        platform: 'ios',
        pendingApply: false,
      },
    });

    expect(mockReportInstalled).toHaveBeenCalledWith('bundle-drop-app', 'hash-raw-error', {
      channelName: 'General',
      platform: 'ios',
      installId: 'install-null-runtime',
      runtimeVersion: null,
      environment: null,
      userProperties: undefined,
    });
    expect(consoleSpy).toHaveBeenCalledWith('⚠️ Failed to report bundle install:', null);
    consoleSpy.mockRestore();
  });

  it('reports initialized runtime environment with install telemetry', async () => {
    initializeBundleDropRuntime({
      environment: 'production',
    });
    setMockFile(INSTALL_ID_PATH, 'install-env');
    mockGetDownloadedBundlePathNative.mockResolvedValue(
      '/mock/doc/bundle-drop/bundles/hash-env/main.jsbundle',
    );
    mockReportInstalled.mockResolvedValue({ data: undefined } as never);

    await reportInstalledIfReady({
      hasBundle: true,
      info: {
        hash: 'hash-env',
        channelName: 'General',
        platform: 'android',
        pendingApply: false,
        runtimeVersion: '1.0.0',
      },
    });

    expect(mockReportInstalled).toHaveBeenCalledWith('bundle-drop-app', 'hash-env', {
      channelName: 'General',
      platform: 'android',
      installId: 'install-env',
      runtimeVersion: '1.0.0',
      environment: 'production',
      userProperties: undefined,
    });
  });

  it('reports local rollback telemetry with empty optional context', async () => {
    setMockFile(INSTALL_ID_PATH, 'install-minimal');
    mockReportLocalRollback.mockResolvedValue({ data: undefined } as never);

    await reportLocalRollback('hash-minimal', {
      reason: 'crash_loop',
      failedAt: 0,
    });

    expect(mockReportLocalRollback).toHaveBeenCalledWith('bundle-drop-app', 'hash-minimal', {
      reason: 'crash_loop',
      previousHash: null,
      channelName: null,
      platform: 'android',
      installId: 'install-minimal',
      runtimeVersion: '1.0.0',
      environment: null,
      userProperties: undefined,
      crashCount: null,
      failedAt: null,
    });
  });

  it('reports local rollback telemetry with a null runtime when no fallback exists', async () => {
    const contextModule = require('../mocks/context') as typeof import('../mocks/context') & {
      runtimeVersion?: string;
    };
    contextModule.runtimeVersion = undefined;
    setMockFile(INSTALL_ID_PATH, 'install-rollback-null-runtime');
    mockReportLocalRollback.mockResolvedValue({ data: undefined } as never);

    await reportLocalRollback('hash-rollback-null-runtime', {
      reason: 'crash_loop',
      failedAt: 0,
    });

    expect(mockReportLocalRollback).toHaveBeenCalledWith('bundle-drop-app', 'hash-rollback-null-runtime', {
      reason: 'crash_loop',
      previousHash: null,
      channelName: null,
      platform: 'android',
      installId: 'install-rollback-null-runtime',
      runtimeVersion: null,
      environment: null,
      userProperties: undefined,
      crashCount: null,
      failedAt: null,
    });
  });

  it('reports local rollback health telemetry and propagates delivery failures', async () => {
    initializeBundleDropRuntime({
      environment: 'production',
    });
    setMockFile(INSTALL_ID_PATH, 'install-rollback');
    setMockFile(
      USER_PROPERTIES_PATH,
      JSON.stringify({
        properties: {
          tier: 'beta',
        },
      }),
    );
    mockReportLocalRollback.mockResolvedValue({ data: undefined } as never);

    await reportLocalRollback('hash-bad', {
      reason: 'crash_loop',
      failedAt: 1_000,
      crashCount: 3,
      channelName: 'General',
      runtimeVersion: '2.0.0',
      previousHash: 'hash-prev',
    });

    expect(mockReportLocalRollback).toHaveBeenCalledWith('bundle-drop-app', 'hash-bad', {
      reason: 'crash_loop',
      previousHash: 'hash-prev',
      channelName: 'General',
      platform: 'android',
      installId: 'install-rollback',
      runtimeVersion: '2.0.0',
      environment: 'production',
      userProperties: {
        tier: 'beta',
      },
      crashCount: 3,
      failedAt: '1970-01-01T00:16:40.000Z',
    });

    mockReportLocalRollback.mockRejectedValueOnce(null);
    await expect(
      reportLocalRollback('hash-bad', {
        reason: 'crash_loop',
        failedAt: 1_000,
      }),
    ).rejects.toBeNull();
  });
});
