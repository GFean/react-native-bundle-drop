import { waitForRuntimeState, waitForStartup } from './serviceTestLifecycle';
type RuntimeServiceModule = typeof import('../../runtime/service');

const releaseTestListeners = new Set<() => void>();

const INIT_ERROR =
  'BundleDrop has not been initialized. Call BundleDrop.init({ environment, ... }) before using OTA APIs or useBundleDrop().';
const DISABLED_STATUS = 'BundleDrop is disabled';

const createBundleListItem = (hash = 'hash-12', bundleVersion = 12) => ({
  hash,
  bundleVersion,
  version: `1.0.${bundleVersion}`,
  platform: 'android' as const,
  runtimeVersion: '1.0.0',
  releaseNotes: null,
  createdAt: '2026-03-29T00:00:00.000Z',
  downloadUrl: `https://cdn.example.com/${hash}.zip`,
});

const loadRuntimeServiceModule = (overrides?: {
  rollbackResult?: { rolledBack: boolean; reason?: string };
  pendingState?: { hasBundle: boolean; info?: unknown; pendingApply: boolean };
  decision?: any;
  applyResult?: { status: 'applied' | 'noBundle' | 'disabled' | 'alreadyApplied' | 'blocked'; reason?: 'BUNDLE_PREVIOUSLY_FAILED'; skippedHash?: string };
  downloadResult?: { status: 'staged' | 'upToDate' | 'disabled' | 'incompatible' | 'rollback'; reason?: string; skippedFailedBundle?: boolean; skippedHash?: string };
  invokeCheckCallback?: boolean;
  invokeApplyCallback?: boolean;
  invokeDownloadCallback?: boolean;
  invokeInstallCallback?: boolean;
  onCheckStarted?: () => void;
  checkError?: Error;
  readBundleInfoError?: Error;
  channelsResult?: string[];
  channelsError?: Error;
  bundlesResult?: {
    items: unknown[];
    nextCursor: string | null;
    hasMore: boolean;
  };
  bundlesError?: Error;
  installResult?: { status: 'staged' | 'upToDate' | 'disabled' | 'incompatible' | 'rollback'; reason?: string };
  waitForCheck?: Promise<void>;
  waitForRecoveryTelemetry?: Promise<void>;
  recoveryTelemetryError?: Error;
  reportHealthyError?: Error;
  setOtaEnabledPromise?: Promise<void>;
  nativeModuleAvailable?: boolean;
  nativePipelineAvailable?: boolean;
  expoOtaStartupEnabled?: boolean;
  runtimeDeliveryMode?: 'v1' | 'shadow' | 'v2';
  pendingRollback?: { reason?: string; channelName: string };
  nativeOta?: {
    session?: {
      startupCheckOwned: boolean;
      startupChannel?: string;
      startupLocalVerificationDeferred?: boolean;
      startupPending?: boolean;
      startupPhase?: 'checking' | 'downloading';
      diagnostics?: unknown[];
    };
    decision?: import('../../api/types').UpdateCheckResponse;
    staged?: { bundlePath: string; info: import('../../bundleInfo').BundleInfo };
    stageResult?: import('../../manager/downloadAndInstall').DownloadUpdateResult;
    failResolve?: boolean;
    failStage?: boolean;
    stageErrorCode?: 'DOWNLOAD_FAILED' | 'RESOLVE_FAILED';
    selectedHash?: string | null;
    quarantineStaged?: boolean;
    denyActivation?: boolean;
  };
}) => {
  jest.resetModules();

  const downloadUpdate = jest.fn(async (
    options?: Parameters<typeof import('../../manager/downloadAndInstall').downloadUpdate>[0],
    onStatusUpdate?: (status: string) => void,
  ) => {
    const result = overrides?.downloadResult ?? { status: 'staged' as const };
    if (result.status === 'staged') options?.onDownloadStart?.();
    if (overrides?.invokeDownloadCallback) {
      onStatusUpdate?.('download progress');
    }
    return result;
  });
  const installBundle = jest.fn(
    async (
      _hash?: string,
      _downloadUrl?: string,
      _bundleVersion?: number,
      _version?: string,
      _runtimeVersion?: string,
      options?: import('../../manager/downloadAndInstall').InstallBundleOptions,
    ) => {
      const result = overrides?.installResult ?? { status: 'staged' as const };
      if (result.status === 'staged') options?.onDownloadStart?.();
      if (overrides?.invokeInstallCallback) {
        options?.onStatusUpdate?.('install progress');
      }
      return result;
    },
  );
  const checkForUpdate = jest.fn(async (_channelName?: string, onStatusUpdate?: (status: string) => void) => {
    overrides?.onCheckStarted?.();
    if (overrides?.checkError) {
      throw overrides.checkError;
    }
    if (overrides?.invokeCheckCallback) {
      onStatusUpdate?.('check progress');
    }
    await overrides?.waitForCheck;
    return overrides?.decision ?? null;
  });
  const getAvailableChannels = jest.fn(async () => {
    if (overrides?.channelsError) {
      throw overrides.channelsError;
    }
    return overrides?.channelsResult ?? ['General', 'Beta'];
  });
  const getAvailableBundles = jest.fn(async () => {
    if (overrides?.bundlesError) {
      throw overrides.bundlesError;
    }
    return (
      overrides?.bundlesResult ?? {
        items: [{ hash: 'hash-1', bundleVersion: 1, version: '1.0.0' }],
        nextCursor: null,
        hasMore: false,
      }
    );
  });
  const applyUpdate = jest.fn(async (
    onStatusUpdate?: (status: string) => void,
    onBeforeRestart?: () => void,
    onApplyStart?: () => void,
  ) => {
    const result = overrides?.applyResult ?? { status: 'applied' as const };
    if (result.status === 'applied') onApplyStart?.();
    if (overrides?.invokeApplyCallback) {
      onStatusUpdate?.('apply progress');
    }
    if (result.status === 'applied') {
      onBeforeRestart?.();
    }
    return result;
  });
  const getUpdateState = jest.fn(async () =>
    overrides?.pendingState ?? { hasBundle: false, info: null, pendingApply: false }
  );
  const reconcileAppliedBundleOnLaunch = jest.fn<Promise<any>, [any?]>(
    async () => ({ hash: 'hash-1', pendingApply: false }),
  );
  const reportActiveBundleHealthy = jest.fn(async () => {
    if (overrides?.reportHealthyError) {
      throw overrides.reportHealthyError;
    }
    return true;
  });
  const readStartupRecoveryState = jest.fn(async () => ({
    protocolVersion: 1,
    revision: 0,
    phase: 'idle' as const,
    quarantinedHashes: [],
    pendingRecoveryEvents: [],
  }));
  const reconcileStartupRecovery = jest.fn(async (state: unknown) => {
    if (overrides?.recoveryTelemetryError) {
      throw overrides.recoveryTelemetryError;
    }
    await overrides?.waitForRecoveryTelemetry;
    return state;
  });
  const rollbackStartupBundle = jest.fn(async (forceEmbedded: boolean) => ({
    rolledBack: overrides?.rollbackResult?.rolledBack ?? true,
    toEmbedded: forceEmbedded,
    ...(forceEmbedded ? {} : { hash: 'c'.repeat(64) }),
  }));
  const isBundleHashFailed = jest.fn(async () => overrides?.nativeOta?.quarantineStaged ?? false);
  const readBundleInfo = jest.fn(async () => {
    if (overrides?.readBundleInfoError) {
      throw overrides.readBundleInfoError;
    }
    return { hash: 'hash-1', pendingApply: true };
  });
  const readCurrentBundleHash = jest.fn(async () => 'hash-1');
  const getDownloadedBundlePathNative = jest.fn(async () => '/bundles/hash-1/main.jsbundle');
  const restartReactNativeNative = jest.fn();
  let finishNativeEnablement!: () => void;
  const nativeEnablement = new Promise<void>(resolve => { finishNativeEnablement = resolve; });
  const setOtaEnabledNative = jest.fn(async (_enabled: boolean) => {
    finishNativeEnablement();
    await overrides?.setOtaEnabledPromise;
  });
  const warnIfStartupRecoveryUnavailableNative = jest.fn();
  let pendingRollback = overrides?.pendingRollback ?? null;
  const readPendingRollback = jest.fn(async () => pendingRollback);
  const stageRollback = jest.fn(async (channelName: string, reason?: string) => {
    pendingRollback = { channelName, reason };
  });
  const clearPendingRollback = jest.fn(async () => { pendingRollback = null; });
  const isPendingRollbackCurrent = jest.fn(async (intent, channelName) => intent.channelName === channelName);
  let staged = overrides?.nativeOta?.staged;
  const nativeOta = {
    nativeOtaProtocolVersion: overrides?.nativePipelineAvailable === false ||
      overrides?.nativeModuleAvailable === false ? undefined : 1,
    configureOtaSession: jest.fn(async (request: string) => {
      await setOtaEnabledNative(JSON.parse(request).enabled);
      return JSON.stringify(overrides?.nativeOta?.session ?? { startupCheckOwned: false });
    }),
    setStartupChannelOverride: jest.fn(async (_channel: string | null): Promise<boolean | void> => { staged = undefined; }),
    setOtaSessionChannel: jest.fn(async (_channel: string) => { staged = undefined; }),
    resolveOtaUpdate: jest.fn(async (_request: string) => {
      if (overrides?.nativeOta?.failResolve) throw new Error('offline');
      return JSON.stringify({ decision: overrides?.nativeOta?.decision ?? null, scopeRevision: 7, diagnostics: [] });
    }),
    stageOtaUpdate: jest.fn(async (_request: string) => {
      if (overrides?.nativeOta?.stageErrorCode) {
        throw Object.assign(new Error('offline'), { code: overrides.nativeOta.stageErrorCode });
      }
      if (overrides?.nativeOta?.failStage) throw new Error('offline');
      return JSON.stringify({
        result: overrides?.nativeOta?.stageResult ?? { status: 'upToDate' },
        diagnostics: [],
      });
    }),
    getStagedOtaUpdate: jest.fn(async () => staged ? JSON.stringify(staged) : null),
    activateStagedOtaUpdate: jest.fn(async (_hash: string) => {
      if (overrides?.nativeOta?.denyActivation) return false;
      staged = undefined;
      return true;
    }),
  };
  const eventSubscription = { remove: jest.fn(() => { releaseTestListeners.delete(cleanup); }) };
  const cleanup = () => { eventSubscription.remove(); };
  const addListener = jest.fn((_name: string, _emit: (event: unknown) => void) => {
    releaseTestListeners.add(cleanup);
    return eventSubscription;
  });
  jest.doMock('react-native', () => ({
    ...jest.requireActual('react-native'),
    NativeModules: { BundleDrop: nativeOta },
    NativeEventEmitter: jest.fn(() => ({ addListener })),
  }));

  jest.doMock('../../manager/pendingRollback', () => ({
    readPendingRollback, stageRollback, clearPendingRollback, isPendingRollbackCurrent,
  }));

  jest.doMock('../../manager/downloadAndInstall', () => overrides?.nativeOta
    ? jest.requireActual('../../manager/downloadAndInstall')
    : { downloadUpdate, installBundle });
  jest.doMock('../../manager/updateCheck', () => ({
    checkForUpdate: overrides?.nativeOta
      ? jest.requireActual('../../manager/updateCheck').checkForUpdate
      : checkForUpdate,
    getAvailableChannels,
    getAvailableBundles,
  }));
  jest.doMock('../../manager/updateState', () => ({
    applyUpdate: overrides?.nativeOta
      ? jest.requireActual('../../manager/updateState').applyUpdate
      : applyUpdate,
    getUpdateState,
    reconcileAppliedBundleOnLaunch,
  }));
  jest.doMock('../../manager/rollbackState', () => ({
    isBundleHashFailed,
    readStartupRecoveryState,
    reconcileStartupRecovery,
    reportActiveBundleHealthy,
    rollbackStartupBundle,
  }));
  jest.doMock('../../bundleInfo', () => ({
    readBundleInfo,
  }));
  jest.doMock('../../context', () => ({
    config: {
      projectType: 'expo',
      serverUrl: 'https://api.example.com',
      project: { slug: 'playground', apiKey: 'public-key' },
      runtimeDelivery: overrides?.runtimeDeliveryMode
        ? overrides.runtimeDeliveryMode === 'v2'
          ? {
              mode: 'v2',
              manifestBaseUrl: 'https://manifests.example.com',
              manifestAccessId: 'access-id',
              publicKeys: { key: {} },
            }
          : { mode: overrides.runtimeDeliveryMode }
        : undefined,
    },
    bundleDropConfig: {
      rollback: { maxCrashCount: 3, healthCheckMode: 'auto', healthyAfterSec: 0 },
    },
    defaultChannel: 'General',
    BUNDLE_DROP_ROOT: '/mock/doc/bundle-drop',
    runtimeVersion: '1.0.0',
  }));
  jest.doMock('../../fs/bundlePointer', () => ({
    readCurrentBundleHash,
  }));
  jest.doMock('../../native/bundleDropNative', () => ({
    getDownloadedBundlePathNative,
    getStartupRecoverySelectedHashNative: () => overrides?.nativeOta?.selectedHash,
    isBundleDropNativeAvailable: () => overrides?.nativeModuleAvailable ?? true,
    isExpoOtaStartupEnabledNative: () => overrides?.expoOtaStartupEnabled ??
      overrides?.nativeModuleAvailable !== false,
    restartReactNativeNative,
    setOtaEnabledNative,
    warnIfStartupRecoveryUnavailableNative,
  }));

  const service = require('../../runtime/service') as RuntimeServiceModule;

  return {
    service,
    cleanup,
    mocks: {
      downloadUpdate,
      installBundle,
      checkForUpdate,
      getAvailableChannels,
      getAvailableBundles,
      applyUpdate,
      getUpdateState,
      reconcileAppliedBundleOnLaunch,
      reportActiveBundleHealthy,
      readStartupRecoveryState,
      reconcileStartupRecovery,
      rollbackStartupBundle,
      readBundleInfo,
      readCurrentBundleHash,
      getDownloadedBundlePathNative,
      restartReactNativeNative,
      setOtaEnabledNative,
      nativeEnablement,
      warnIfStartupRecoveryUnavailableNative,
      nativeOta,
      addListener,
      eventSubscription,
      readPendingRollback, stageRollback, clearPendingRollback, isPendingRollbackCurrent,
    },
  };
};

describe('runtime/service', () => {
  afterEach(() => {
    releaseTestListeners.forEach(cleanup => cleanup());
    jest.resetModules();
    jest.unmock('../../manager/downloadAndInstall');
    jest.unmock('../../manager/updateCheck');
    jest.unmock('../../manager/updateState');
    jest.unmock('../../manager/rollbackState');
    jest.unmock('../../manager/pendingRollback');
    jest.unmock('../../bundleInfo');
    jest.unmock('../../context');
    jest.unmock('../../fs/bundlePointer');
    jest.unmock('../../native/bundleDropNative');
    jest.unmock('react-native');
  });

  describe('native OTA pipeline', () => {
    const stagedHash = 'a'.repeat(64);
    const staged = {
      bundlePath: `/bundles/${stagedHash}/main.jsbundle`,
      info: { hash: stagedHash, channelName: 'General', pendingApply: true },
    };
    const decision = {
      action: 'INSTALL' as const,
      channelName: 'General',
      hash: stagedHash,
      downloadUrl: 'https://cdn.example.com/update.zip',
    };
    const startupOptions = { environment: 'production', policy: 'immediate' as const };

    it.each([
      ['check', 'EDGE_GENERATION_UNAVAILABLE', '⏳ Update check deferred'],
      ['authorization', 'EDGE_GENERATION_UNAVAILABLE', '⏳ Update check deferred'],
      ['check', 'EDGE_MANIFEST_UNAVAILABLE', '⏳ Update check deferred'],
      ['check', 'INVALID_CHANNEL', '⚠️ Bundle Drop channel is invalid'],
    ])('reports timer-zero %s with %s without reloading', async (phase, reason, status) => {
      const { service, mocks } = loadRuntimeServiceModule({
        nativeOta: {
          decision: phase === 'check' ? { action: 'NOOP', channelName: 'General', reason } : decision,
          stageResult: { status: 'upToDate', reason },
        },
      });
      service.initBundleDrop(startupOptions);
      await waitForStartup(service);
      expect(service.getBundleDropSnapshot().status).toBe(status);
      expect(mocks.nativeOta.stageOtaUpdate).toHaveBeenCalledTimes(phase === 'check' ? 0 : 1);
      expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
    });

    it('hydrates locally and skips JS update orchestration when native owns the check', async () => {
      const { service, mocks } = loadRuntimeServiceModule({
        nativeOta: {
          session: {
            startupCheckOwned: true,
            startupChannel: 'Saved',
            diagnostics: [{ name: 'manifest_hit' }, { name: 'unsupported_diagnostic' }],
          },
          staged,
        },
        pendingState: { hasBundle: true, info: { hash: 'hash-1' }, pendingApply: false },
      });
      const diagnostics = jest.fn();
      service.initBundleDrop({ ...startupOptions, onRuntimeDeliveryDiagnostic: diagnostics });
      await waitForStartup(service);

      expect(service.getChannelName()).toBe('Saved');
      expect(mocks.nativeOta.resolveOtaUpdate).not.toHaveBeenCalled();
      expect(mocks.nativeOta.stageOtaUpdate).not.toHaveBeenCalled();
      expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
      expect(mocks.reconcileAppliedBundleOnLaunch).toHaveBeenCalledTimes(1);
      expect(diagnostics).toHaveBeenCalledTimes(1);
      expect(await service.getInstalledBundleInfo()).toEqual(staged.info);
      expect(await service.getObservabilityContext()).toMatchObject({ source: 'ota', dist: 'hash-1' });
    });

    it('hands the exact timer-zero decision and scope revision to the native installer', async () => {
      const { service, mocks } = loadRuntimeServiceModule({
        nativeOta: { decision, stageResult: { status: 'staged', hash: stagedHash, bundlePath: staged.bundlePath } },
      });
      service.initBundleDrop({ ...startupOptions, policy: 'on-next-launch' });
      await waitForStartup(service);

      expect(mocks.checkForUpdate).not.toHaveBeenCalled();
      expect(mocks.downloadUpdate).not.toHaveBeenCalled();
      expect(mocks.nativeOta.resolveOtaUpdate).toHaveBeenCalledTimes(1);
      expect(mocks.nativeOta.stageOtaUpdate).toHaveBeenCalledTimes(1);
      expect(JSON.parse(mocks.nativeOta.resolveOtaUpdate.mock.calls[0][0])).toMatchObject({ automatic: true });
      expect(JSON.parse(mocks.nativeOta.stageOtaUpdate.mock.calls[0][0])).toMatchObject({
        channelName: 'General', policy: 'on-next-launch', allowColdLaunch: true, scopeRevision: 7, decision, automatic: true,
      });
      expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
    });

    it('preserves explicit init and session channels while setting a future override independently', async () => {
      const { service, mocks } = loadRuntimeServiceModule({
        nativeOta: { session: { startupCheckOwned: false, startupChannel: 'Saved' }, staged },
      });
      await expect(service.setStartupChannelOverride('  ')).rejects.toThrow('non-empty channel');
      await service.setStartupChannelOverride('  Later  ');
      service.initBundleDrop({ environment: 'production', channelName: 'Session' });
      await waitForStartup(service);
      expect(JSON.parse(mocks.nativeOta.configureOtaSession.mock.calls[0][0])).toEqual({
        channelName: 'Session', explicitChannel: true, enabled: true,
      });

      await service.setStartupChannelOverride(null);
      expect(service.getChannelName()).toBe('Session');
      expect(mocks.nativeOta.setStartupChannelOverride.mock.calls).toEqual([['Later'], [null]]);
      service.setChannel('New Session');
      await service.checkLatest();
      expect(mocks.nativeOta.setOtaSessionChannel.mock.calls).toEqual([['New Session']]);
      expect(JSON.parse(mocks.nativeOta.resolveOtaUpdate.mock.calls[0][0]).channelName).toBe('New Session');
    });

    it('preserves staged and rollback state when native reports there is no override to clear', async () => {
      const { service, mocks } = loadRuntimeServiceModule({
        nativeOta: { staged }, pendingRollback: { channelName: 'General' },
      });
      service.initBundleDrop({ environment: 'production', policy: 'manual' });
      await waitForStartup(service);
      const getStagedCalls = mocks.nativeOta.getStagedOtaUpdate.mock.calls.length;
      mocks.nativeOta.setStartupChannelOverride.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await service.setStartupChannelOverride(null);
      await service.setStartupChannelOverride(null);

      expect(mocks.nativeOta.setStartupChannelOverride.mock.calls).toEqual([[null], [null]]);
      expect(mocks.clearPendingRollback).not.toHaveBeenCalled();
      expect(mocks.nativeOta.getStagedOtaUpdate).toHaveBeenCalledTimes(getStagedCalls);
      expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
    });

    it('finishes rollback cleanup if the native override was cleared before a disk error', async () => {
      const { service, mocks } = loadRuntimeServiceModule({ pendingRollback: { channelName: 'General' } });
      mocks.nativeOta.setStartupChannelOverride.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      mocks.clearPendingRollback.mockRejectedValueOnce(new Error('disk error'));

      await expect(service.setStartupChannelOverride(null)).rejects.toThrow('disk error');
      await expect(service.setStartupChannelOverride(null)).resolves.toBeUndefined();

      expect(mocks.clearPendingRollback).toHaveBeenCalledTimes(2);
      expect(await mocks.readPendingRollback()).toBeNull();
    });

    it('allows a later native scope change to retry after a write fails', async () => {
      const { service, mocks } = loadRuntimeServiceModule({ nativeOta: {} });
      mocks.nativeOta.setStartupChannelOverride.mockRejectedValueOnce(new Error('write failed'));
      await expect(service.setStartupChannelOverride('Later')).rejects.toThrow('write failed');
      await expect(service.setStartupChannelOverride('Later')).resolves.toBeUndefined();
      expect(mocks.nativeOta.setStartupChannelOverride).toHaveBeenCalledTimes(2);
    });

    it('routes manual staging to native without granting automatic cold activation', async () => {
      const { service, mocks } = loadRuntimeServiceModule({ nativeOta: { staged } });
      service.initBundleDrop({ environment: 'production' });
      await waitForStartup(service);
      await service.downloadUpdate();
      expect(JSON.parse(mocks.nativeOta.stageOtaUpdate.mock.calls[0][0])).toMatchObject({
        channelName: 'General', policy: 'manual', allowColdLaunch: false,
      });
      expect(await service.applyUpdate()).toEqual({ status: 'applied' });
      expect(mocks.nativeOta.activateStagedOtaUpdate).toHaveBeenCalledWith(stagedHash);
      expect(mocks.restartReactNativeNative).toHaveBeenCalledTimes(1);
      expect(mocks.applyUpdate).not.toHaveBeenCalled();
    });

    it('does not report a download when native invalidates the stage', async () => {
      const { service } = loadRuntimeServiceModule({ nativeOta: { stageResult: { status: 'disabled' } } });
      service.initBundleDrop({ environment: 'production' });
      await expect(service.downloadAndStage()).resolves.toEqual({
        result: { status: 'disabled' }, status: DISABLED_STATUS,
      });
    });

    it.each([
      [{ quarantineStaged: true }, { status: 'blocked', reason: 'BUNDLE_PREVIOUSLY_FAILED', skippedHash: stagedHash }],
      [{ denyActivation: true }, { status: 'noBundle' }],
    ])('rechecks native staged eligibility at explicit apply (%j)', async (nativeOta, result) => {
      const { service, mocks } = loadRuntimeServiceModule({ nativeOta: { ...nativeOta, staged } });
      service.initBundleDrop({ environment: 'production' });
      await waitForStartup(service);
      expect(await service.applyUpdate()).toEqual(result);
      expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
    });

    it('handles late native progress without a second check or reload', async () => {
      const { service, mocks, cleanup } = loadRuntimeServiceModule({ nativeOta: {
        session: { startupCheckOwned: true }, staged,
      } });
      service.initBundleDrop(startupOptions);
      await waitForStartup(service);
      const emit = mocks.addListener.mock.calls[0][1];

      emit({ source: 'startup', phase: 'downloading', channelName: 'other' });
      expect(service.getBundleDropSnapshot().updatePhase).toBe('idle');
      emit({ source: 'startup', phase: 'downloading', channelName: 'General', status: 'Downloading' });
      expect(service.getBundleDropSnapshot()).toMatchObject({ isBusy: true, updatePhase: 'downloading', status: 'Downloading' });
      emit({ source: 'startup', phase: 'idle', status: 'Downloaded' });
      expect(service.getBundleDropSnapshot()).toMatchObject({ isBusy: false, updatePhase: 'idle', status: 'Downloaded' });
      expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
      await service.getRuntimeUpdateState();
      cleanup();
      expect(mocks.eventSubscription.remove).toHaveBeenCalledTimes(1);
    });

    it('reconciles terminal progress that arrives before JS adopts the saved channel', async () => {
      let finishSession!: () => void;
      const { service, mocks } = loadRuntimeServiceModule({
        setOtaEnabledPromise: new Promise(resolve => { finishSession = resolve; }),
        nativeOta: { session: { startupCheckOwned: true, startupChannel: 'Saved', startupPending: true } },
      });
      service.initBundleDrop(startupOptions);
      mocks.addListener.mock.calls[0][1]({ source: 'startup', channelName: 'Saved', phase: 'idle' });
      finishSession();
      await waitForStartup(service);
      expect(service.getBundleDropSnapshot()).toMatchObject({
        channelName: 'Saved', isBusy: false, updatePhase: 'idle',
      });
      expect(mocks.nativeOta.resolveOtaUpdate).not.toHaveBeenCalled();
    });

    it('ignores late progress after the app explicitly disables OTA', () => {
      const { service, mocks } = loadRuntimeServiceModule({ nativeOta: {} });
      service.initBundleDrop({ environment: 'production', enabled: false });
      mocks.addListener.mock.calls[0][1]({
        source: 'startup', phase: 'downloading', status: 'Downloading',
      });
      expect(service.getBundleDropSnapshot()).toMatchObject({
        isEnabled: false, isBusy: false, updatePhase: 'idle', status: DISABLED_STATUS,
      });
    });

    it('reports native failures through the public check and download result contracts', async () => {
      const { service, mocks } = loadRuntimeServiceModule({ nativeOta: { failResolve: true, failStage: true } });
      service.initBundleDrop({ environment: 'production' });
      await waitForStartup(service);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await expect(service.checkForUpdate()).resolves.toBeNull();
        await expect(service.downloadUpdate()).rejects.toMatchObject({
          name: 'BundleDropError', code: 'INSTALL_FAILED',
        });
        expect(mocks.checkForUpdate).not.toHaveBeenCalled();
        expect(mocks.downloadUpdate).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it.each([
      ['DOWNLOAD_FAILED', 'download'],
      ['RESOLVE_FAILED', 'resolve'],
    ] as const)('preserves structured native %s failures', async (code, step) => {
      const { service } = loadRuntimeServiceModule({ nativeOta: { stageErrorCode: code } });
      service.initBundleDrop({ environment: 'production' });
      await expect(service.downloadUpdate()).rejects.toMatchObject({ name: 'BundleDropError', code, step });
    });

    it('uses project trust in the native request and preserves its exact decision', async () => {
      const managed = {
        ...decision,
        runtimeDelivery: { generation: 8, selectedMode: 'full' as const, targetReleaseRef: 'release-8' },
      };
      const { service, mocks } = loadRuntimeServiceModule({
        runtimeDeliveryMode: 'v2',
        nativeOta: { decision: managed },
      });
      service.initBundleDrop({ ...startupOptions, policy: 'on-next-launch' });
      await waitForStartup(service);
      const request = JSON.parse(mocks.nativeOta.stageOtaUpdate.mock.calls[0][0]);
      expect(request.config.runtimeDelivery.manifestAccessId).toBe('access-id');
      expect(request.decision).toEqual(managed);
      expect(request.scopeRevision).toBe(7);
    });

    it('uses the same native installer for explicit full-download calls', async () => {
      const { service, mocks } = loadRuntimeServiceModule({ nativeOta: {} });
      service.initBundleDrop({ environment: 'production' });
      await service.installBundle(stagedHash, decision.downloadUrl);
      await service.installBundle(stagedHash, decision.downloadUrl, 2, '1.0.1', 'app-runtime');
      const requests = mocks.nativeOta.stageOtaUpdate.mock.calls.map(([json]) => JSON.parse(json));
      expect(requests[0].decision).toMatchObject({
        action: 'INSTALL', mode: 'full', hash: stagedHash, runtimeVersion: '1.0.0',
      });
      expect(requests[1].decision).toMatchObject({
        action: 'INSTALL', mode: 'full', hash: stagedHash, runtimeVersion: 'app-runtime',
      });
      expect(requests.map(request => request.allowColdLaunch)).toEqual([false, false]);
    });

    it('uses the captured running hash and progress independently of the pending pointer', async () => {
      const { service, mocks } = loadRuntimeServiceModule({
        nativeOta: {
          session: { startupCheckOwned: true, startupPending: true, startupPhase: 'downloading' },
          selectedHash: stagedHash,
        },
      });
      service.initBundleDrop(startupOptions);
      await waitForStartup(service);
      expect(mocks.reconcileAppliedBundleOnLaunch).toHaveBeenCalledWith(expect.objectContaining({
        bundlePath: `/mock/doc/bundle-drop/bundles/${stagedHash}/main.jsbundle`, currentHash: stagedHash,
      }));
      expect(mocks.readCurrentBundleHash).not.toHaveBeenCalled();
      expect(service.getBundleDropSnapshot()).toMatchObject({ isBusy: true, updatePhase: 'downloading' });

      const emit = mocks.addListener.mock.calls[0][1];
      const statuses = jest.fn();
      mocks.nativeOta.stageOtaUpdate.mockImplementationOnce(async () => {
        emit({ source: 'startup', phase: 'idle' });
        emit({ source: 'bridge', phase: 'downloading', status: 'Verifying bundle' });
        return JSON.stringify({ result: { status: 'upToDate' }, diagnostics: [] });
      });
      await service.downloadUpdate(statuses);
      expect(statuses).toHaveBeenCalledWith('Verifying bundle');
      expect(service.getBundleDropSnapshot()).toMatchObject({ isBusy: false, updatePhase: 'idle' });
    });

    it('represents an embedded first render even when a local pointer exists', async () => {
      const { service, mocks } = loadRuntimeServiceModule({ nativeOta: { selectedHash: null } });
      service.initBundleDrop({ environment: 'production' });
      await waitForStartup(service);
      expect(mocks.reconcileAppliedBundleOnLaunch).toHaveBeenCalledWith(expect.objectContaining({
        currentHash: null, bundlePath: null,
      }));
    });

    it('keeps local recovery and install metadata when verification runs past startup', async () => {
      const { service, mocks } = loadRuntimeServiceModule({
        pendingState: { hasBundle: false, info: { hash: stagedHash }, pendingApply: false },
        nativeOta: {
          session: { startupCheckOwned: true, startupLocalVerificationDeferred: true },
          selectedHash: null,
        },
      });
      service.initBundleDrop(startupOptions);
      await waitForStartup(service);
      expect(mocks.readStartupRecoveryState).not.toHaveBeenCalled();
      expect(mocks.reconcileAppliedBundleOnLaunch).not.toHaveBeenCalled();
      expect(mocks.nativeOta.resolveOtaUpdate).not.toHaveBeenCalled();
      await expect(service.getRuntimeUpdateState()).resolves.toMatchObject({ hasBundle: false, info: null });
      await expect(service.getObservabilityContext()).resolves.toMatchObject({ source: 'embedded' });
    });

    it('logs a failed native stage refresh without breaking progress', async () => {
      const { service, mocks } = loadRuntimeServiceModule({ nativeOta: {} });
      service.initBundleDrop({ environment: 'production' });
      await waitForStartup(service);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mocks.nativeOta.getStagedOtaUpdate.mockRejectedValueOnce(new Error('native read failed'));
        mocks.addListener.mock.calls[0][1]({ source: 'startup', phase: 'idle' });
        await new Promise(resolve => setImmediate(resolve));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to refresh'), expect.any(Error));
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('requires initialization before runtime actions can be used', async () => {
    const { service } = loadRuntimeServiceModule();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      service.setChannel('Beta');
      expect(service.getBundleDropSnapshot().channelName).toBe('General');
      await expect(service.checkLatest()).resolves.toEqual({
        response: null,
        status: DISABLED_STATUS,
      });
      await expect(service.fetchAvailableChannels()).resolves.toEqual([]);
      expect(service.getChannelName()).toBe('General');
      expect(warnSpy).toHaveBeenCalledWith(INIT_ERROR);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('keeps Expo development runtimes usable when the native adapter is unavailable', async () => {
    (globalThis as { __DEV__?: boolean }).__DEV__ = true;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const { service, mocks } = loadRuntimeServiceModule({ nativeModuleAvailable: false });

      service.initBundleDrop({ environment: 'development' });
      await waitForStartup(service);

      expect(service.getBundleDropSnapshot()).toMatchObject({
        status: DISABLED_STATUS,
        isEnabled: false,
        isBusy: false,
      });
      expect(mocks.setOtaEnabledNative).not.toHaveBeenCalled();
      expect(mocks.reconcileAppliedBundleOnLaunch).not.toHaveBeenCalled();
      await expect(service.checkLatest()).resolves.toEqual({
        response: null,
        status: DISABLED_STATUS,
      });
      expect(warnSpy).toHaveBeenCalledWith(
        '[BundleDrop] OTA startup is unavailable in this Expo runtime. ' +
          'Expo Go and standard Debug/development-client builds keep Metro priority, so OTA features are disabled. ' +
          'Use a non-Debug/Release native build to test Bundle Drop updates.',
      );
    } finally {
      warnSpy.mockRestore();
      delete (globalThis as { __DEV__?: boolean }).__DEV__;
    }
  });

  it('disables OTA APIs when an Expo development client keeps Metro startup priority', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { service, mocks } = loadRuntimeServiceModule({
      nativeModuleAvailable: true,
      expoOtaStartupEnabled: false,
    });

    try {
      service.initBundleDrop({ environment: 'development' });
      await waitForStartup(service);

      expect(service.getBundleDropSnapshot()).toMatchObject({
        status: DISABLED_STATUS,
        isEnabled: false,
      });
      expect(mocks.setOtaEnabledNative).not.toHaveBeenCalled();
      expect(mocks.reconcileAppliedBundleOnLaunch).not.toHaveBeenCalled();
      await expect(service.checkLatest()).resolves.toEqual({
        response: null,
        status: DISABLED_STATUS,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('persists an explicit disabled init even in an Expo development client', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { service, mocks } = loadRuntimeServiceModule({
      nativeModuleAvailable: true,
      expoOtaStartupEnabled: false,
    });
    try {
      service.initBundleDrop({ environment: 'development', enabled: false });
      await mocks.nativeEnablement;
      expect(mocks.setOtaEnabledNative).toHaveBeenCalledWith(false);
      expect(service.getBundleDropSnapshot().isEnabled).toBe(false);
      expect(mocks.reconcileAppliedBundleOnLaunch).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('supports an explicit disabled init mode without starting OTA work', async () => {
    const { service, mocks } = loadRuntimeServiceModule();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      service.initBundleDrop({
        environment: 'development',
        enabled: false,
        channelName: 'Dev',
      });

      expect(mocks.reconcileAppliedBundleOnLaunch).not.toHaveBeenCalled();
      expect(mocks.reportActiveBundleHealthy).not.toHaveBeenCalled();
      expect(service.getBundleDropSnapshot()).toEqual({
        status: DISABLED_STATUS,
        isBusy: false,
        updatePhase: 'idle',
        isEnabled: false,
        channelName: 'Dev',
        installedInfo: null,
        pendingApply: false,
        hasBundle: false,
        availableChannels: [],
      });

      service.setChannel('Beta');
      expect(service.getChannelName()).toBe('Beta');
      expect(service.getBundleDropSnapshot().channelName).toBe('Beta');

      await expect(service.checkLatest()).resolves.toEqual({
        response: null,
        status: DISABLED_STATUS,
      });
      await expect(service.downloadAndStage()).resolves.toEqual({
        result: { status: 'disabled' },
        status: DISABLED_STATUS,
      });
      await expect(service.applyDownloadedUpdate()).resolves.toEqual({
        result: { status: 'disabled' },
        status: DISABLED_STATUS,
      });
      await expect(service.reportHealthy()).resolves.toBeUndefined();
      await expect(service.fetchAvailableChannels()).resolves.toEqual([]);
      await expect(service.fetchAvailableBundles()).resolves.toEqual({
        items: [],
        nextCursor: null,
        hasMore: false,
      });
      await expect(service.installBundle('hash', 'https://cdn.example.com/hash.zip')).resolves.toEqual({
        status: 'disabled',
      });
      await expect(service.installBundleFromListItem({
        hash: 'hash',
        bundleVersion: 1,
        version: '1.0.0',
        platform: 'android',
        runtimeVersion: '1.0.0',
        releaseNotes: null,
        createdAt: '2026-03-29T00:00:00.000Z',
        downloadUrl: 'https://cdn.example.com/hash.zip',
      })).resolves.toEqual({
        result: { status: 'disabled' },
        status: DISABLED_STATUS,
      });
      await expect(service.getInstalledBundleInfo()).resolves.toBeNull();
      await expect(service.getRuntimeUpdateState()).resolves.toEqual({
        hasBundle: false,
        info: null,
        pendingApply: false,
      });

      expect(warnSpy).toHaveBeenCalledWith(
        'BundleDrop is disabled. OTA APIs are running in no-op mode because BundleDrop.init({ enabled: false, ... }) was used.',
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('initializes once, runs local bootstrap in manual mode, and rejects different re-init config', async () => {
    const { service, mocks } = loadRuntimeServiceModule();

    service.initBundleDrop({
      environment: 'production',
      onStatusUpdate: jest.fn(),
    });
    await waitForStartup(service);

    expect(mocks.reconcileAppliedBundleOnLaunch).toHaveBeenCalledTimes(1);
    expect(mocks.reportActiveBundleHealthy).not.toHaveBeenCalled();
    expect(mocks.checkForUpdate).not.toHaveBeenCalled();
    expect(service.getBundleDropSnapshot()).toMatchObject({
      isEnabled: true,
      channelName: 'General',
      isBusy: false,
      pendingApply: false,
      hasBundle: false,
    });

    service.setChannel('Beta');
    expect(service.getChannelName()).toBe('Beta');
    expect(service.getBundleDropSnapshot()).toMatchObject({
      isEnabled: true,
      channelName: 'Beta',
      status: 'Click the button to check for updates',
    });

    service.initBundleDrop({
      environment: 'production',
    });
    expect(mocks.reconcileAppliedBundleOnLaunch).toHaveBeenCalledTimes(1);
    expect(service.getChannelName()).toBe('Beta');
    expect(() =>
      service.initBundleDrop({
      environment: 'staging',
      }),
    ).toThrow('different runtime config');
  });

  it('preserves explicit reportHealthy while native owns automatic health timing', async () => {
    const { service, mocks } = loadRuntimeServiceModule();

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);
    expect(mocks.reportActiveBundleHealthy).not.toHaveBeenCalled();

    await service.reportHealthy();
    expect(mocks.reportActiveBundleHealthy).toHaveBeenCalledWith();
  });

  it('reports healthy without waiting for startup network work to finish', async () => {
    const unresolvedCheck = new Promise<void>(() => undefined);
    const { service, mocks } = loadRuntimeServiceModule({
      waitForCheck: unresolvedCheck,
    });

    service.initBundleDrop({ environment: 'production', policy: 'immediate' });
    await service.reportHealthy();

    expect(mocks.reportActiveBundleHealthy).toHaveBeenCalledWith();
  });

  it('does not block local startup on pending recovery telemetry delivery', async () => {
    const pendingTelemetry = new Promise<void>(() => undefined);
    const { service, mocks } = loadRuntimeServiceModule({
      waitForRecoveryTelemetry: pendingTelemetry,
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    expect(mocks.reconcileStartupRecovery).toHaveBeenCalledTimes(1);
    expect(service.getBundleDropSnapshot().isBusy).toBe(false);
  });

  it('warns without failing startup when recovery telemetry reconciliation rejects', async () => {
    const telemetryError = new Error('telemetry unavailable');
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { service } = loadRuntimeServiceModule({
      recoveryTelemetryError: telemetryError,
    });

    try {
      service.initBundleDrop({ environment: 'production' });
      await waitForStartup(service);
      await Promise.resolve();

      expect(warnSpy).toHaveBeenCalledWith(
        '⚠️ Failed to reconcile BundleDrop startup recovery telemetry:',
        telemetryError,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('does not report a candidate healthy after apply has requested a restart', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    await expect(service.applyDownloadedUpdate()).resolves.toEqual({
      result: { status: 'applied' },
      status: '✅ Update applied, reloading...',
    });
    await service.reportHealthy();

    expect(mocks.applyUpdate).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), expect.any(Function));
    expect(mocks.reportActiveBundleHealthy).not.toHaveBeenCalled();
  });

  it('does not clear a pending restart guard on duplicate init', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);
    await service.applyDownloadedUpdate();

    service.initBundleDrop({ environment: 'production' });
    await service.reportHealthy();

    expect(mocks.reportActiveBundleHealthy).not.toHaveBeenCalled();
  });

  it('keeps a single active flow and supports state subscription cleanup', async () => {
    const { service } = loadRuntimeServiceModule();
    const listener = jest.fn();
    const unsubscribe = service.subscribeBundleDropState(listener);

    service.initBundleDrop({ environment: 'production' });
    expect(service.isUpdateFlowActive()).toBe(true);
    const pendingCheck = service.checkLatest();
    await expect(service.fetchAvailableChannels()).resolves.toEqual(['General', 'Beta']);
    await expect(service.fetchAvailableBundles()).resolves.toEqual({
      items: [{ hash: 'hash-1', bundleVersion: 1, version: '1.0.0' }],
      nextCursor: null,
      hasMore: false,
    });
    expect(() => service.setChannel('Beta')).toThrow('Another update flow is already in progress');
    await expect(pendingCheck).resolves.toEqual({
      response: null,
      status: '⚠️ Unable to check for updates. Try again.',
    });
    expect(listener).toHaveBeenCalled();
    expect(service.isUpdateFlowActive()).toBe(false);

    unsubscribe();
    listener.mockClear();
    service.initBundleDrop({ environment: 'production' });
    expect(listener).not.toHaveBeenCalled();
  });

  it('rejects overlapping runtime update actions after startup has finished', async () => {
    let releaseCheck!: () => void;
    const waitForCheck = new Promise<void>(resolve => {
      releaseCheck = resolve;
    });
    const { service } = loadRuntimeServiceModule({
      waitForCheck,
      decision: { action: 'NOOP' },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    const pendingCheck = service.checkLatest();
    await expect(service.downloadAndStage()).rejects.toThrow('Another update flow is already in progress');

    releaseCheck();

    await expect(pendingCheck).resolves.toEqual({
      response: { action: 'NOOP' },
      status: '✅ You have the latest version',
    });
  });

  it('reports the startup check, download, and immediate apply in order', async () => {
    let releaseCheck!: () => void;
    const waitForCheck = new Promise<void>(resolve => { releaseCheck = resolve; });
    let signalCheckStarted!: () => void;
    const checkStarted = new Promise<void>(resolve => { signalCheckStarted = resolve; });
    const { service, mocks } = loadRuntimeServiceModule({
      decision: {
        action: 'INSTALL',
        hash: 'hash-2',
        downloadUrl: 'https://cdn.example.com/hash-2.zip',
      },
      waitForCheck,
      onCheckStarted: signalCheckStarted,
    });
    const phases = [service.getBundleDropSnapshot().updatePhase];
    service.subscribeBundleDropState(() => {
      const { updatePhase } = service.getBundleDropSnapshot();
      if (updatePhase !== phases[phases.length - 1]) phases.push(updatePhase);
    });
    mocks.applyUpdate.mockImplementationOnce(async (_status, onBeforeRestart, onApplyStart) => {
      expect(service.getBundleDropSnapshot().updatePhase).toBe('downloading');
      onApplyStart?.();
      expect(service.getBundleDropSnapshot().updatePhase).toBe('applying');
      onBeforeRestart?.();
      return { status: 'applied' };
    });

    service.initBundleDrop({ environment: 'production', policy: 'immediate' });
    await checkStarted;
    expect(service.getBundleDropSnapshot()).toMatchObject({
      isBusy: true,
      updatePhase: 'checking',
    });
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();

    releaseCheck();
    await waitForStartup(service);
    expect(mocks.applyUpdate).toHaveBeenCalledTimes(1);
    expect(phases).toEqual(['idle', 'checking', 'downloading', 'applying', 'idle']);
  });

  it('returns to idle while a staged bundle waits for a manual apply', async () => {
    const { service, mocks } = loadRuntimeServiceModule();
    service.initBundleDrop({ environment: 'production', policy: 'manual' });
    await waitForStartup(service);

    const phases = [service.getBundleDropSnapshot().updatePhase];
    service.subscribeBundleDropState(() => {
      const { updatePhase } = service.getBundleDropSnapshot();
      if (updatePhase !== phases[phases.length - 1]) phases.push(updatePhase);
    });
    mocks.getUpdateState.mockResolvedValueOnce({
      hasBundle: true, info: { hash: 'hash-2' }, pendingApply: true,
    });

    await service.downloadUpdate();
    expect(service.getBundleDropSnapshot()).toMatchObject({
      pendingApply: true,
      updatePhase: 'idle',
    });
    await service.applyUpdate();

    expect(phases).toEqual(['idle', 'checking', 'downloading', 'idle', 'applying', 'idle']);
  });

  it('returns to idle when a download fails after starting', async () => {
    const { service, mocks } = loadRuntimeServiceModule();
    service.initBundleDrop({ environment: 'production', policy: 'manual' });
    await waitForStartup(service);
    mocks.downloadUpdate.mockImplementationOnce(async options => {
      expect(service.getBundleDropSnapshot().updatePhase).toBe('checking');
      options?.onDownloadStart?.();
      expect(service.getBundleDropSnapshot().updatePhase).toBe('downloading');
      throw new Error('download failed');
    });

    await expect(service.downloadUpdate()).rejects.toThrow('download failed');
    expect(service.getBundleDropSnapshot()).toMatchObject({
      isBusy: false,
      updatePhase: 'idle',
    });
  });

  it('reconciles native startup recovery without making a JS rollback decision', async () => {
    const { service, mocks } = loadRuntimeServiceModule();

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    expect(mocks.readStartupRecoveryState).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileStartupRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.rollbackStartupBundle).not.toHaveBeenCalled();
    expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
    expect(mocks.checkForUpdate).not.toHaveBeenCalled();
  });

  it('captures startup failures without leaking the lock', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { service } = loadRuntimeServiceModule({
      readBundleInfoError: new Error('prefetch failed'),
    });

    try {
      service.initBundleDrop({ environment: 'production' });
      await waitForRuntimeState(
        service,
        () => service.getBundleDropSnapshot().status === '⚠️ Failed to initialize BundleDrop',
      );
      expect(service.isUpdateFlowActive()).toBe(false);
      expect(consoleSpy).toHaveBeenCalledWith(
        '❌ BundleDrop startup failed:',
        expect.any(Error),
      );
      await expect(service.getObservabilityContext()).resolves.toMatchObject({
        source: 'embedded',
        dist: 'embedded',
        context: null,
      });
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('applies a previously downloaded update immediately when policy is immediate', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: true,
        info: { hash: 'hash-1', pendingApply: true },
        pendingApply: true,
      },
      applyResult: { status: 'applied' },
    });
    const statusSpy = jest.fn();

    service.initBundleDrop({
      environment: 'production',
      policy: 'immediate',
      onStatusUpdate: statusSpy,
    });
    await waitForStartup(service);

    expect(mocks.reconcileAppliedBundleOnLaunch).toHaveBeenCalled();
    expect(mocks.reportActiveBundleHealthy).not.toHaveBeenCalled();
    expect(statusSpy).toHaveBeenCalledWith('♻️ Applying previously downloaded update...');
    expect(mocks.applyUpdate).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), expect.any(Function));
    expect(mocks.checkForUpdate).not.toHaveBeenCalled();
  });

  it('defers a pending update until the next launch when requested', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: true,
        info: { hash: 'hash-1', pendingApply: true },
        pendingApply: true,
      },
    });
    const statusSpy = jest.fn();

    service.initBundleDrop({
      environment: 'production',
      policy: 'on-next-launch',
      onStatusUpdate: statusSpy,
    });
    await waitForStartup(service);

    expect(statusSpy).toHaveBeenCalledWith('✅ Update downloaded; will apply on next launch.');
    expect(mocks.checkForUpdate).not.toHaveBeenCalled();
  });

  it('handles startup check-only failures, server rollback, and noop/incompatible responses', async () => {
    const failedCheck = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
      decision: null,
    });
    const failedStatus = jest.fn();

    failedCheck.service.initBundleDrop({
      environment: 'production',
      checkOnly: true,
      onStatusUpdate: failedStatus,
    });
    await waitForStartup(failedCheck.service);
    expect(failedStatus).toHaveBeenCalledWith('⚠️ Unable to check for updates. Try again.');

    const rollback = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
      decision: {
        action: 'ROLLBACK',
        reason: 'CURRENT_REVOKED_NO_SAFE_TARGET',
      },
    });
    const rollbackStatus = jest.fn();
    rollback.mocks.rollbackStartupBundle.mockImplementationOnce(async forceEmbedded => {
      expect(rollback.service.getBundleDropSnapshot().updatePhase).toBe('applying');
      return { rolledBack: true, toEmbedded: forceEmbedded };
    });

    rollback.service.initBundleDrop({
      environment: 'production',
      checkOnly: true,
      onStatusUpdate: rollbackStatus,
    });
    await waitForStartup(rollback.service);
    expect(rollbackStatus).toHaveBeenCalledWith('↩️ Server requested rollback...');
    expect(rollback.mocks.rollbackStartupBundle).toHaveBeenCalledTimes(1);
    expect(rollback.mocks.rollbackStartupBundle).toHaveBeenCalledWith(true);
    expect(rollback.mocks.restartReactNativeNative).toHaveBeenCalledTimes(1);
    expect(rollback.service.getBundleDropSnapshot().updatePhase).toBe('idle');

    const incompatible = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
      decision: {
        action: 'NOOP',
        incompatible: true,
      },
    });
    const incompatibleStatus = jest.fn();

    incompatible.service.initBundleDrop({
      environment: 'production',
      checkOnly: true,
      onStatusUpdate: incompatibleStatus,
    });
    await waitForStartup(incompatible.service);
    expect(incompatibleStatus).toHaveBeenCalledWith('⛔️ No compatible update for this binary');

    const upToDate = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
      decision: {
        action: 'NOOP',
        incompatible: false,
      },
    });
    const upToDateStatus = jest.fn();
    const onPhase = jest.fn();
    upToDate.service.subscribeBundleDropState(() => {
      onPhase(upToDate.service.getBundleDropSnapshot().updatePhase);
    });

    upToDate.service.initBundleDrop({
      environment: 'production',
      checkOnly: true,
      onStatusUpdate: upToDateStatus,
    });
    await waitForStartup(upToDate.service);
    expect(upToDateStatus).toHaveBeenCalledWith('✅ You have the latest version');
    expect(onPhase).toHaveBeenCalledWith('checking');
    expect(onPhase).not.toHaveBeenCalledWith('downloading');
    expect(onPhase).not.toHaveBeenCalledWith('applying');
    expect(onPhase).toHaveBeenLastCalledWith('idle');
  });

  it.each([
    'CURRENT_REVOKED_NO_COMPATIBLE_TARGET',
    'CURRENT_REVOKED_NO_SAFE_TARGET',
    'CURRENT_REVOKED_ORIGIN_UNAVAILABLE',
  ])('forces native rollback for %s', async reason => {
    const { service, mocks } = loadRuntimeServiceModule({
      decision: { action: 'ROLLBACK', reason },
    });

    service.initBundleDrop({ environment: 'production', checkOnly: true });
    await waitForStartup(service);

    expect(mocks.rollbackStartupBundle).toHaveBeenCalledWith(true);
  });

  it('does not activate an ordinary rollback during a startup check', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      decision: { action: 'ROLLBACK', reason: 'SERVER_REQUESTED_ROLLBACK' },
    });

    service.initBundleDrop({ environment: 'production', checkOnly: true });
    await waitForStartup(service);

    expect(mocks.rollbackStartupBundle).not.toHaveBeenCalled();
    expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
  });

  it.each(['immediate', 'on-next-launch'] as const)(
    'applies an authorization rollback during %s startup',
    async policy => {
      const { service, mocks } = loadRuntimeServiceModule({
        decision: {
          action: 'INSTALL',
          hash: 'new-hash',
          mode: 'full',
          runtimeDelivery: {
            generation: 7,
            targetReleaseRef: 'release-7',
            selectedMode: 'full',
          },
        },
        downloadResult: {
          status: 'rollback',
          reason: 'CURRENT_REVOKED_NO_SAFE_TARGET',
        },
      });

      service.initBundleDrop({ environment: 'production', policy });
      await waitForStartup(service);

      expect(mocks.downloadUpdate).toHaveBeenCalledTimes(1);
      expect(mocks.rollbackStartupBundle).toHaveBeenCalledWith(true);
      expect(mocks.restartReactNativeNative).toHaveBeenCalledTimes(1);
      expect(mocks.applyUpdate).not.toHaveBeenCalled();
    },
  );

  it('preserves previous-or-native behavior for a non-revocation authorization rollback', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      decision: {
        action: 'INSTALL',
        hash: 'new-hash',
        downloadUrl: 'https://cdn.example/new.zip',
      },
      downloadResult: {
        status: 'rollback',
        reason: 'SERVER_REQUESTED_ROLLBACK',
      },
    });

    service.initBundleDrop({ environment: 'production', policy: 'immediate' });
    await waitForStartup(service);

    expect(mocks.rollbackStartupBundle).toHaveBeenCalledWith(false);
    expect(mocks.restartReactNativeNative).toHaveBeenCalledTimes(1);
    expect(mocks.applyUpdate).not.toHaveBeenCalled();
  });

  it('guards missing resolved targets and handles staged, up-to-date, and incompatible startup downloads', async () => {
    const missingTarget = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
      decision: {
        action: 'INSTALL',
        hash: 'hash-3',
      },
    });
    const missingStatus = jest.fn();

    missingTarget.service.initBundleDrop({
      environment: 'production',
      policy: 'on-next-launch',
      onStatusUpdate: missingStatus,
    });
    await waitForStartup(missingTarget.service);
    expect(missingStatus).toHaveBeenCalledWith('⚠️ Update available but missing download URL');
    expect(missingTarget.mocks.downloadUpdate).not.toHaveBeenCalled();

    const nextLaunch = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
      decision: {
        action: 'INSTALL',
        hash: 'hash-4',
        downloadUrl: 'https://cdn.example.com/hash-4.zip',
        manifestUrl: 'https://cdn.example.com/hash-4-manifest.json',
        bundleVersion: 4,
        version: '1.0.4',
        runtimeVersion: '1.0.0',
      },
      downloadResult: {
        status: 'staged',
      },
    });
    const nextLaunchStatus = jest.fn();

    nextLaunch.service.initBundleDrop({
      environment: 'production',
      policy: 'on-next-launch',
      channelName: 'Beta',
      onStatusUpdate: nextLaunchStatus,
    });
    await waitForStartup(nextLaunch.service);

    expect(nextLaunch.mocks.downloadUpdate).toHaveBeenCalledWith(
      {
        channelName: 'Beta',
        automatic: true,
        onDownloadStart: expect.any(Function),
        decision: {
          action: 'INSTALL',
          hash: 'hash-4',
          downloadUrl: 'https://cdn.example.com/hash-4.zip',
          manifestUrl: 'https://cdn.example.com/hash-4-manifest.json',
          bundleVersion: 4,
          version: '1.0.4',
          runtimeVersion: '1.0.0',
        },
      },
      expect.any(Function),
    );
    expect(nextLaunchStatus).toHaveBeenCalledWith('✅ Update downloaded for next launch');

    const patchDecision = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
      decision: {
        action: 'INSTALL',
        hash: 'hash-patch-target',
        mode: 'patch',
        manifestUrl: 'https://cdn.example.com/hash-patch-target-manifest.json',
        baseHash: 'hash-patch-base',
        patchSet: {
          algorithm: 'xdelta3-vcdiff',
          patchSetHash: 'patch-set-hash',
          patchesUrl: 'https://cdn.example.com/patch-set.zip',
        },
        fallback: {
          mode: 'full',
          downloadUrl: 'https://cdn.example.com/hash-patch-target.zip',
        },
      },
      downloadResult: {
        status: 'staged',
      },
    });

    patchDecision.service.initBundleDrop({
      environment: 'production',
      policy: 'on-next-launch',
    });
    await waitForStartup(patchDecision.service);

    expect(patchDecision.mocks.downloadUpdate).toHaveBeenCalledWith(
      {
        channelName: 'General',
        automatic: true,
        onDownloadStart: expect.any(Function),
        decision: {
          action: 'INSTALL',
          hash: 'hash-patch-target',
          manifestUrl: 'https://cdn.example.com/hash-patch-target-manifest.json',
          mode: 'patch',
          baseHash: 'hash-patch-base',
          patchSet: {
            algorithm: 'xdelta3-vcdiff',
            patchSetHash: 'patch-set-hash',
            patchesUrl: 'https://cdn.example.com/patch-set.zip',
          },
          fallback: {
            mode: 'full',
            downloadUrl: 'https://cdn.example.com/hash-patch-target.zip',
          },
        },
      },
      expect.any(Function),
    );

    const immediate = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
      decision: {
        action: 'INSTALL',
        hash: 'hash-5',
        downloadUrl: 'https://cdn.example.com/hash-5.zip',
      },
      downloadResult: {
        status: 'staged',
      },
      applyResult: {
        status: 'applied',
      },
    });

    immediate.service.initBundleDrop({
      environment: 'production',
      policy: 'immediate',
    });
    await waitForStartup(immediate.service);

    expect(immediate.mocks.downloadUpdate).toHaveBeenCalled();
    expect(immediate.mocks.applyUpdate).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), expect.any(Function));

    const upToDate = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
      decision: {
        action: 'INSTALL',
        hash: 'hash-6',
        downloadUrl: 'https://cdn.example.com/hash-6.zip',
      },
      invokeDownloadCallback: true,
      downloadResult: {
        status: 'upToDate',
      },
    });

    upToDate.service.initBundleDrop({
      environment: 'production',
      policy: 'on-next-launch',
    });
    await waitForStartup(upToDate.service);
    expect(upToDate.mocks.downloadUpdate).toHaveBeenCalled();

    const incompatible = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
      decision: {
        action: 'INSTALL',
        hash: 'hash-7',
        downloadUrl: 'https://cdn.example.com/hash-7.zip',
      },
      downloadResult: {
        status: 'incompatible',
      },
    });
    const incompatibleStatus = jest.fn();

    incompatible.service.initBundleDrop({
      environment: 'production',
      policy: 'immediate',
      onStatusUpdate: incompatibleStatus,
    });
    await waitForStartup(incompatible.service);
    expect(incompatibleStatus).toHaveBeenCalledWith('⛔️ No compatible update for this binary');
    expect(incompatible.mocks.applyUpdate).not.toHaveBeenCalled();
  });

  it('preserves v2 authorization context through manual, next-launch, immediate, and check-only startup policies', async () => {
    const v2Decision = {
      action: 'INSTALL',
      hash: 'hash-v2',
      bundleVersion: 7,
      runtimeVersion: '1.0.0',
      mode: 'full',
      runtimeDelivery: {
        generation: 7,
        targetReleaseRef: 'release-v2',
        selectedMode: 'full',
      },
    };

    const manual = loadRuntimeServiceModule({
      pendingState: { hasBundle: false, info: null, pendingApply: false },
      decision: v2Decision,
    });
    manual.service.initBundleDrop({ environment: 'production', policy: 'manual' });
    await waitForStartup(manual.service);
    expect(manual.mocks.downloadUpdate).not.toHaveBeenCalled();

    const nextLaunch = loadRuntimeServiceModule({
      pendingState: { hasBundle: false, info: null, pendingApply: false },
      decision: v2Decision,
    });
    nextLaunch.service.initBundleDrop({ environment: 'production', policy: 'on-next-launch' });
    await waitForStartup(nextLaunch.service);
    expect(nextLaunch.mocks.downloadUpdate).toHaveBeenCalledWith({
      channelName: 'General',
      automatic: true,
      onDownloadStart: expect.any(Function),
      decision: expect.objectContaining({
        hash: 'hash-v2',
        runtimeDelivery: v2Decision.runtimeDelivery,
      }),
    }, expect.any(Function));

    const immediate = loadRuntimeServiceModule({
      pendingState: { hasBundle: false, info: null, pendingApply: false },
      decision: v2Decision,
    });
    immediate.service.initBundleDrop({ environment: 'production', policy: 'immediate' });
    await waitForStartup(immediate.service);
    expect(immediate.mocks.downloadUpdate).toHaveBeenCalled();
    expect(immediate.mocks.applyUpdate).toHaveBeenCalled();

    const checkOnly = loadRuntimeServiceModule({
      pendingState: { hasBundle: false, info: null, pendingApply: false },
      decision: v2Decision,
    });
    checkOnly.service.initBundleDrop({
      environment: 'production',
      policy: 'immediate',
      checkOnly: true,
    });
    await waitForStartup(checkOnly.service);
    expect(checkOnly.mocks.downloadUpdate).not.toHaveBeenCalled();
  });

  it('exposes runtime actions, fetch fallbacks, and install helpers through the singleton service', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      decision: {
        action: 'INSTALL',
        hash: 'hash-9',
        downloadUrl: 'https://cdn.example.com/hash-9.zip',
        bundleVersion: 9,
      },
      downloadResult: { status: 'staged' },
      invokeCheckCallback: true,
      invokeApplyCallback: true,
      invokeDownloadCallback: true,
      pendingState: {
        hasBundle: true,
        info: { hash: 'hash-9', pendingApply: true },
        pendingApply: true,
      },
      channelsResult: ['General', 'Beta'],
      bundlesResult: {
        items: [{ hash: 'hash-9', bundleVersion: 9, version: '1.0.9' }],
        nextCursor: 'cursor-2',
        hasMore: true,
      },
      installResult: { status: 'staged' },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    const checkStatusSpy = jest.fn();
    await expect(service.checkLatest(checkStatusSpy)).resolves.toEqual({
      response: {
        action: 'INSTALL',
        hash: 'hash-9',
        downloadUrl: 'https://cdn.example.com/hash-9.zip',
        bundleVersion: 9,
      },
      status: '⬇️ Update available (v9)',
    });
    expect(checkStatusSpy).toHaveBeenCalledWith('check progress');

    const downloadStatusSpy = jest.fn();
    await expect(service.downloadAndStage(downloadStatusSpy)).resolves.toEqual({
      result: { status: 'staged' },
      status: '✅ Update downloaded. Will apply on next launch or when you call applyUpdate.',
    });
    expect(downloadStatusSpy).toHaveBeenCalled();

    const applyStatusSpy = jest.fn();
    await expect(service.applyDownloadedUpdate(applyStatusSpy)).resolves.toEqual({
      result: { status: 'applied' },
      status: '✅ Update applied, reloading...',
    });
    expect(applyStatusSpy).toHaveBeenCalledWith('apply progress');

    await expect(service.fetchAvailableChannels()).resolves.toEqual(['General', 'Beta']);
    await expect(service.fetchAvailableBundles({ limit: 20 })).resolves.toEqual({
      items: [{ hash: 'hash-9', bundleVersion: 9, version: '1.0.9' }],
      nextCursor: 'cursor-2',
      hasMore: true,
    });

    await expect(
      service.installBundleFromListItem({
        hash: 'hash-9',
        bundleVersion: 9,
        version: '1.0.9',
        platform: 'android',
        runtimeVersion: '1.0.0',
        releaseNotes: null,
        createdAt: '2026-03-29T00:00:00.000Z',
        downloadUrl: 'https://cdn.example.com/hash-9.zip',
      }),
    ).resolves.toEqual({
      result: { status: 'staged' },
      status: '✅ v9 downloaded. Will apply on next launch or when you call applyUpdate.',
    });

    await expect(service.getInstalledBundleInfo()).resolves.toEqual({ hash: 'hash-9', pendingApply: true });
    await expect(service.getRuntimeUpdateState()).resolves.toEqual({
      hasBundle: true,
      info: { hash: 'hash-9', pendingApply: true },
      pendingApply: true,
    });

    await expect(service.checkForUpdate()).resolves.toEqual({
      action: 'INSTALL',
      hash: 'hash-9',
      downloadUrl: 'https://cdn.example.com/hash-9.zip',
      bundleVersion: 9,
    });
    await expect(service.downloadUpdate()).resolves.toEqual({ status: 'staged' });
    await expect(service.applyUpdate()).resolves.toEqual({ status: 'applied' });
    await expect(service.getAvailableChannels()).resolves.toEqual(['General', 'Beta']);
    await expect(service.getAvailableBundles()).resolves.toEqual({
      items: [{ hash: 'hash-9', bundleVersion: 9, version: '1.0.9' }],
      nextCursor: 'cursor-2',
      hasMore: true,
    });
    await expect(
      service.installBundle('hash-9', 'https://cdn.example.com/hash-9.zip', 9, '1.0.9', '1.0.0'),
    ).resolves.toEqual({ status: 'staged' });

    expect(mocks.installBundle).toHaveBeenCalled();
    expect(service.getBundleDropSnapshot()).toMatchObject({
      availableChannels: ['General', 'Beta'],
      status: '✅ Update downloaded. Will apply on next launch or when you call applyUpdate.',
    });
  });

  it('maps rollback and no-bundle/already-applied statuses for direct runtime actions', async () => {
    const rollbackDownload = loadRuntimeServiceModule({
      decision: {
        action: 'ROLLBACK',
        reason: 'CURRENT_REVOKED_NO_SAFE_TARGET',
      },
      downloadResult: { status: 'rollback', reason: 'CURRENT_REVOKED_NO_SAFE_TARGET' },
    });

    rollbackDownload.service.initBundleDrop({ environment: 'production' });
    await waitForStartup(rollbackDownload.service);
    await expect(rollbackDownload.service.checkLatest()).resolves.toEqual({
      response: {
        action: 'ROLLBACK',
        reason: 'CURRENT_REVOKED_NO_SAFE_TARGET',
      },
      status: '↩️ Rollback requested: CURRENT_REVOKED_NO_SAFE_TARGET',
    });
    expect(rollbackDownload.mocks.rollbackStartupBundle).not.toHaveBeenCalled();
    expect(rollbackDownload.mocks.restartReactNativeNative).not.toHaveBeenCalled();

    await expect(rollbackDownload.service.downloadAndStage()).resolves.toEqual({
      result: { status: 'rollback', reason: 'CURRENT_REVOKED_NO_SAFE_TARGET' },
      status: '↩️ Rollback requested: CURRENT_REVOKED_NO_SAFE_TARGET',
    });
    expect(rollbackDownload.mocks.rollbackStartupBundle).toHaveBeenCalledWith(true);
    expect(rollbackDownload.mocks.restartReactNativeNative).toHaveBeenCalledTimes(1);

    const noBundleApply = loadRuntimeServiceModule({
      applyResult: { status: 'noBundle' },
    });

    noBundleApply.service.initBundleDrop({ environment: 'production' });
    await waitForStartup(noBundleApply.service);
    await expect(noBundleApply.service.applyDownloadedUpdate()).resolves.toEqual({
      result: { status: 'noBundle' },
      status: '⚠️ No downloaded bundle to apply',
    });

    const alreadyApplied = loadRuntimeServiceModule({
      applyResult: { status: 'alreadyApplied' },
    });

    alreadyApplied.service.initBundleDrop({ environment: 'production' });
    await waitForStartup(alreadyApplied.service);
    await expect(alreadyApplied.service.applyDownloadedUpdate()).resolves.toEqual({
      result: { status: 'alreadyApplied' },
      status: 'ℹ️ Bundle already applied',
    });

    const blockedApply = loadRuntimeServiceModule({
      applyResult: { status: 'blocked', reason: 'BUNDLE_PREVIOUSLY_FAILED', skippedHash: 'hash-bad' },
    });

    blockedApply.service.initBundleDrop({ environment: 'production' });
    await waitForStartup(blockedApply.service);
    await expect(blockedApply.service.applyDownloadedUpdate()).resolves.toEqual({
      result: { status: 'blocked', reason: 'BUNDLE_PREVIOUSLY_FAILED', skippedHash: 'hash-bad' },
      status: '⚠️ Update previously failed on this device',
    });
  });

  it('maps local quarantine no-op statuses for checks and downloads', async () => {
    const { service } = loadRuntimeServiceModule({
      decision: {
        action: 'NOOP',
        upToDate: false,
        reason: 'BUNDLE_PREVIOUSLY_FAILED',
        skippedFailedBundle: true,
        skippedHash: 'hash-bad',
      },
      downloadResult: {
        status: 'upToDate',
        reason: 'BUNDLE_PREVIOUSLY_FAILED',
        skippedFailedBundle: true,
        skippedHash: 'hash-bad',
      },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    await expect(service.checkLatest()).resolves.toEqual({
      response: {
        action: 'NOOP',
        upToDate: false,
        reason: 'BUNDLE_PREVIOUSLY_FAILED',
        skippedFailedBundle: true,
        skippedHash: 'hash-bad',
      },
      status: '✅ Current bundle retained; requested update previously failed on this device',
    });
    await expect(service.downloadAndStage()).resolves.toEqual({
      result: {
        status: 'upToDate',
        reason: 'BUNDLE_PREVIOUSLY_FAILED',
        skippedFailedBundle: true,
        skippedHash: 'hash-bad',
      },
      status: '✅ Current bundle retained; requested update previously failed on this device',
    });
  });

  it('stages an ordinary manual rollback without restarting, then revalidates and applies explicitly', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      decision: {
        action: 'ROLLBACK',
      },
      downloadResult: { status: 'rollback' },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    await expect(service.checkLatest()).resolves.toEqual({
      response: { action: 'ROLLBACK' },
      status: '↩️ Rollback requested',
    });
    expect(mocks.rollbackStartupBundle).not.toHaveBeenCalled();
    expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();

    await expect(service.downloadAndStage()).resolves.toEqual({
      result: { status: 'rollback', pendingApply: true },
      status: '↩️ Rollback requested',
    });
    expect(mocks.rollbackStartupBundle).not.toHaveBeenCalled();
    expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
    expect(service.getBundleDropSnapshot().pendingApply).toBe(true);
    await expect(service.applyUpdate()).resolves.toEqual({ status: 'applied' });
    expect(mocks.checkForUpdate).toHaveBeenCalledTimes(2);
    expect(mocks.rollbackStartupBundle).toHaveBeenCalledWith(false);
    expect(mocks.restartReactNativeNative).toHaveBeenCalledTimes(1);
    expect(mocks.applyUpdate).not.toHaveBeenCalled();
  });

  it.each([
    'CURRENT_REVOKED_NO_COMPATIBLE_TARGET',
    'CURRENT_REVOKED_NO_SAFE_TARGET',
    'CURRENT_REVOKED_ORIGIN_UNAVAILABLE',
  ])('preserves immediate manual safety recovery for %s even if intent cleanup fails', async reason => {
    const { service, mocks } = loadRuntimeServiceModule({ downloadResult: { status: 'rollback', reason } });
    service.initBundleDrop({ environment: 'staging', policy: 'manual' });
    await waitForStartup(service);
    mocks.clearPendingRollback.mockRejectedValueOnce(new Error('storage unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(service.downloadUpdate()).resolves.toEqual({ status: 'rollback', reason });
    expect(mocks.rollbackStartupBundle).toHaveBeenCalledWith(true);
    expect(mocks.restartReactNativeNative).toHaveBeenCalledTimes(1);
    expect(mocks.stageRollback).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it.each([
    { action: 'NOOP', reason: 'NO_PUBLISHED_BUNDLE' },
    { action: 'INSTALL', hash: 'replacement' },
    { action: 'ROLLBACK', reason: 'DIFFERENT_ORDINARY_REASON' },
  ])('blocks a staged rollback when refreshed authority changes to %j', async decision => {
    const { service, mocks } = loadRuntimeServiceModule({
      pendingRollback: { channelName: 'General', reason: 'SERVER_REQUESTED_ROLLBACK' },
      decision,
    });
    service.initBundleDrop({ environment: 'staging' });
    await waitForStartup(service);
    expect(service.getBundleDropSnapshot().pendingApply).toBe(true);
    await expect(service.applyUpdate()).resolves.toEqual({ status: 'blocked', reason: 'ROLLBACK_REVALIDATION_FAILED' });
    expect(mocks.rollbackStartupBundle).not.toHaveBeenCalled();
    expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
    expect(mocks.applyUpdate).not.toHaveBeenCalled();
    expect(service.getBundleDropSnapshot().pendingApply).toBe(false);
  });

  it('keeps an ordinary intent retryable when authority is unavailable, then permits explicit apply', async () => {
    const { service, mocks } = loadRuntimeServiceModule({ pendingRollback: { channelName: 'General' } });
    service.initBundleDrop({ environment: 'staging' });
    await waitForStartup(service);
    await expect(service.applyUpdate()).resolves.toEqual({ status: 'blocked', reason: 'ROLLBACK_REVALIDATION_FAILED' });
    expect(service.getBundleDropSnapshot().pendingApply).toBe(true);
    mocks.checkForUpdate.mockResolvedValueOnce({ action: 'ROLLBACK' });
    await expect(service.applyUpdate()).resolves.toEqual({ status: 'applied' });
    expect(mocks.rollbackStartupBundle).toHaveBeenCalledWith(false);
  });

  it.each(['before', 'during'] as const)('blocks a rollback if selection changes %s revalidation', async when => {
    const { service, mocks } = loadRuntimeServiceModule({
      pendingRollback: { channelName: 'General' }, decision: { action: 'ROLLBACK' },
    });
    service.initBundleDrop({ environment: 'staging' });
    await waitForStartup(service);
    if (when === 'during') mocks.isPendingRollbackCurrent.mockResolvedValueOnce(true);
    mocks.isPendingRollbackCurrent.mockResolvedValueOnce(false);
    await expect(service.applyUpdate()).resolves.toEqual({ status: 'blocked', reason: 'ROLLBACK_REVALIDATION_FAILED' });
    expect(mocks.rollbackStartupBundle).not.toHaveBeenCalled();
    expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
  });

  it('upgrades a pending ordinary rollback to confirmed-revocation recovery on apply', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      pendingRollback: { channelName: 'General', reason: 'SERVER_REQUESTED_ROLLBACK' },
      decision: { action: 'ROLLBACK', reason: 'CURRENT_REVOKED_NO_SAFE_TARGET' },
    });
    service.initBundleDrop({ environment: 'staging' });
    await waitForStartup(service);
    await expect(service.applyUpdate()).resolves.toEqual({ status: 'applied' });
    expect(mocks.rollbackStartupBundle).toHaveBeenCalledWith(true);
    expect(mocks.restartReactNativeNative).toHaveBeenCalledTimes(1);
  });

  it('does not restart when native reports that rollback is already complete', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      pendingRollback: { channelName: 'General' }, decision: { action: 'ROLLBACK' },
      rollbackResult: { rolledBack: false },
    });
    service.initBundleDrop({ environment: 'staging' });
    await waitForStartup(service);
    await expect(service.applyUpdate()).resolves.toEqual({ status: 'alreadyApplied' });
    expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
  });

  it('blocks without consuming the intent if the native rollback capability is unavailable', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      pendingRollback: { channelName: 'General' }, decision: { action: 'ROLLBACK' },
    });
    service.initBundleDrop({ environment: 'staging' });
    await waitForStartup(service);
    mocks.rollbackStartupBundle.mockResolvedValueOnce(null as any);
    await expect(service.applyUpdate()).resolves.toEqual({ status: 'blocked', reason: 'ROLLBACK_REVALIDATION_FAILED' });
    expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
    expect(service.getBundleDropSnapshot().pendingApply).toBe(true);
  });

  it.each(['manual', 'immediate', 'on-next-launch'] as const)('never automatically applies a persisted manual rollback under %s', async policy => {
    const { service, mocks } = loadRuntimeServiceModule({
      pendingRollback: { channelName: 'General' }, decision: { action: 'NOOP' },
    });
    service.initBundleDrop({ environment: 'staging', policy });
    await waitForStartup(service);
    expect(mocks.applyUpdate).not.toHaveBeenCalled();
    expect(mocks.rollbackStartupBundle).not.toHaveBeenCalled();
    expect(service.getBundleDropSnapshot().pendingApply).toBe(true);
  });

  it('stages ordinary managed list rollback and discards that intent when a new download is requested', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      runtimeDeliveryMode: 'v2', decision: { action: 'ROLLBACK', reason: 'SERVER_REQUESTED_ROLLBACK' },
      downloadResult: { status: 'upToDate', reason: 'NO_PUBLISHED_BUNDLE' },
    });
    service.initBundleDrop({ environment: 'staging' });
    await waitForStartup(service);
    expect(await service.installBundleFromListItem(createBundleListItem())).toMatchObject({
      result: { status: 'rollback', pendingApply: true },
    });
    expect(mocks.rollbackStartupBundle).not.toHaveBeenCalled();
    expect(service.getBundleDropSnapshot().pendingApply).toBe(true);
    await service.downloadUpdate();
    expect(service.getBundleDropSnapshot().pendingApply).toBe(false);
    expect(mocks.stageRollback).toHaveBeenCalledTimes(1);
  });

  it('returns empty fetch fallbacks and guards bundle list items without download urls', async () => {
    const { service } = loadRuntimeServiceModule({
      channelsError: new Error('channels failed'),
      bundlesError: new Error('bundles failed'),
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    await expect(service.fetchAvailableChannels()).resolves.toEqual([]);
    await expect(service.fetchAvailableBundles()).resolves.toEqual({
      items: [],
      nextCursor: null,
      hasMore: false,
    });
    await expect(
      service.installBundleFromListItem({
        hash: 'hash-10',
        bundleVersion: 10,
        version: '1.0.10',
        platform: 'android',
        runtimeVersion: '1.0.0',
        releaseNotes: null,
        createdAt: '2026-03-29T00:00:00.000Z',
        downloadUrl: null,
      }),
    ).resolves.toEqual({
      result: { status: 'incompatible' },
      status: '⚠️ Bundle is not downloadable (expired or unavailable)',
    });
  });

  it('uses resolved patch transport when an authoritative v2 target matches the selected bundle', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      runtimeDeliveryMode: 'v2',
      decision: {
        action: 'INSTALL',
        hash: 'hash-12',
        bundleHash: 'hash-12',
        mode: 'patch',
        baseHash: 'hash-11',
        manifestUrl: 'https://cdn.example.com/hash-12.manifest.json',
        patchSet: {
          algorithm: 'xdelta3-vcdiff',
          patchSetHash: 'patch-set-hash',
          patchesUrl: 'https://cdn.example.com/hash-11-to-hash-12.patch.zip',
        },
        fallback: {
          mode: 'full',
          downloadUrl: 'https://cdn.example.com/hash-12-full.zip',
        },
        bundleVersion: 12,
        version: '1.0.12',
        runtimeVersion: '1.0.0',
      },
      downloadResult: { status: 'staged' },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    await expect(
      service.installBundleFromListItem(createBundleListItem()),
    ).resolves.toEqual({
      result: { status: 'staged' },
      status: '✅ v12 downloaded. Will apply on next launch or when you call applyUpdate.',
    });

    expect(mocks.downloadUpdate).toHaveBeenCalledWith(
      {
        channelName: 'General',
        onDownloadStart: expect.any(Function),
        decision: expect.objectContaining({
          hash: 'hash-12',
          fallback: { mode: 'full', downloadUrl: 'https://cdn.example.com/hash-12-full.zip' },
          mode: 'patch',
          baseHash: 'hash-11',
          manifestUrl: 'https://cdn.example.com/hash-12.manifest.json',
          patchSet: expect.objectContaining({
            patchSetHash: 'patch-set-hash',
          }),
        }),
      },
      expect.any(Function),
    );
    expect(mocks.installBundle).not.toHaveBeenCalled();
  });

  it('applies an authoritative rollback instead of installing a selected v2 bundle', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      runtimeDeliveryMode: 'v2',
      decision: {
        action: 'ROLLBACK',
        reason: 'CURRENT_REVOKED_NO_SAFE_TARGET',
      },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    await expect(
      service.installBundleFromListItem(createBundleListItem()),
    ).resolves.toEqual({
      result: { status: 'rollback', reason: 'CURRENT_REVOKED_NO_SAFE_TARGET' },
      status: '↩️ Rollback requested: CURRENT_REVOKED_NO_SAFE_TARGET',
    });

    expect(mocks.rollbackStartupBundle).toHaveBeenCalledWith(true);
    expect(mocks.restartReactNativeNative).toHaveBeenCalledTimes(1);
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(mocks.installBundle).not.toHaveBeenCalled();
  });

  it('applies a rollback returned by v2 list-item artifact authorization', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      runtimeDeliveryMode: 'v2',
      decision: {
        action: 'INSTALL',
        hash: 'hash-12',
        runtimeDelivery: {
          generation: 12,
          targetReleaseRef: 'release-12',
          selectedMode: 'full',
        },
      },
      downloadResult: {
        status: 'rollback',
        reason: 'CURRENT_REVOKED_NO_SAFE_TARGET',
      },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    await expect(
      service.installBundleFromListItem(createBundleListItem()),
    ).resolves.toEqual({
      result: { status: 'rollback', reason: 'CURRENT_REVOKED_NO_SAFE_TARGET' },
      status: '↩️ Rollback requested: CURRENT_REVOKED_NO_SAFE_TARGET',
    });

    expect(mocks.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.rollbackStartupBundle).toHaveBeenCalledWith(true);
    expect(mocks.restartReactNativeNative).toHaveBeenCalledTimes(1);
    expect(mocks.installBundle).not.toHaveBeenCalled();
  });

  it.each([
    ['a different INSTALL target', { action: 'INSTALL', hash: 'other-hash' }, undefined],
    ['a NOOP decision', { action: 'NOOP', reason: 'UP_TO_DATE' }, undefined],
    ['an empty decision', null, undefined],
    ['a resolve failure', null, new Error('resolve unavailable')],
  ])('fails closed for managed list installs after %s', async (_case, decision, checkError) => {
    const { service, mocks } = loadRuntimeServiceModule({
      runtimeDeliveryMode: 'v2',
      decision,
      checkError,
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    await expect(
      service.installBundleFromListItem(createBundleListItem()),
    ).resolves.toEqual({
      result: { status: 'incompatible' },
      status: '⚠️ Selected bundle is not authorized by the current runtime delivery decision',
    });

    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(mocks.installBundle).not.toHaveBeenCalled();
  });

  it.each(['v1', 'shadow'] as const)(
    'preserves direct list-item fallback for the deprecated %s config when resolve fails',
    async runtimeDeliveryMode => {
      const { service, mocks } = loadRuntimeServiceModule({
        runtimeDeliveryMode,
        checkError: new Error('resolve unavailable'),
        installResult: { status: 'staged' },
      });

      service.initBundleDrop({ environment: 'production' });
      await waitForStartup(service);

      await expect(
        service.installBundleFromListItem(createBundleListItem('hash-13', 13)),
      ).resolves.toEqual({
        result: { status: 'staged' },
        status: '✅ v13 downloaded. Will apply on next launch or when you call applyUpdate.',
      });

      expect(mocks.installBundle).toHaveBeenCalledWith(
        'hash-13',
        'https://cdn.example.com/hash-13.zip',
        13,
        '1.0.13',
        '1.0.0',
        expect.objectContaining({
          channelName: 'General',
          onDownloadStart: expect.any(Function),
        }),
      );
    },
  );

  it('blocks direct URL installs with managed runtime delivery', async () => {
    const { service, mocks } = loadRuntimeServiceModule({ runtimeDeliveryMode: 'v2' });
    const statusSpy = jest.fn();

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    await expect(
      service.installBundle(
        'hash-12',
        'https://cdn.example.com/hash-12.zip',
        12,
        '1.0.12',
        '1.0.0',
        statusSpy,
      ),
    ).resolves.toEqual({ status: 'incompatible' });

    expect(statusSpy).toHaveBeenCalledWith(
      '⚠️ Direct URL installs are unavailable with managed runtime delivery; use downloadUpdate or a bundle-list item',
    );
    expect(mocks.installBundle).not.toHaveBeenCalled();
  });

  it.each(['v1', 'shadow'] as const)(
    'preserves direct URL installs for the deprecated %s config',
    async runtimeDeliveryMode => {
      const { service, mocks } = loadRuntimeServiceModule({
        runtimeDeliveryMode,
        installResult: { status: 'staged' },
      });

      service.initBundleDrop({ environment: 'production' });
      await waitForStartup(service);

      await expect(
        service.installBundle(
          'hash-12',
          'https://cdn.example.com/hash-12.zip',
          12,
          '1.0.12',
          '1.0.0',
        ),
      ).resolves.toEqual({ status: 'staged' });

      expect(mocks.installBundle).toHaveBeenCalledTimes(1);
    },
  );

  it('uses the active runtime channel for singleton actions while still allowing bundle list overrides', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      decision: {
        action: 'INSTALL',
        hash: 'hash-12',
        downloadUrl: 'https://cdn.example.com/hash-12.zip',
      },
      bundlesResult: {
        items: [{ hash: 'hash-12', bundleVersion: 12, version: '1.0.12' }],
        nextCursor: null,
        hasMore: false,
      },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    service.setChannel('Beta');

    await service.checkLatest();
    await service.downloadAndStage();
    await service.fetchAvailableBundles();
    await service.fetchAvailableBundles({ channelName: 'Gamma', limit: 10 });

    expect(mocks.checkForUpdate).toHaveBeenNthCalledWith(1, 'Beta', expect.any(Function), false);
    expect(mocks.downloadUpdate).toHaveBeenCalledWith(
      { channelName: 'Beta', onDownloadStart: expect.any(Function) },
      expect.any(Function),
    );
    expect(mocks.getAvailableBundles).toHaveBeenNthCalledWith(1, {
      channelName: 'Beta',
    });
    expect(mocks.getAvailableBundles).toHaveBeenNthCalledWith(2, {
      channelName: 'Gamma',
      limit: 10,
    });
  });

  it('returns null installed info when local metadata is empty', async () => {
    const { service } = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: false,
        info: null,
        pendingApply: false,
      },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    await expect(service.getInstalledBundleInfo()).resolves.toBeNull();
  });

  it('returns undefined status for non-staged bundle installs and relays explicit install progress callbacks', async () => {
    const { service, mocks } = loadRuntimeServiceModule({
      installResult: { status: 'incompatible' },
      invokeInstallCallback: true,
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    const installProgressSpy = jest.fn();
    await expect(
      service.installBundle(
        'hash-11',
        'https://cdn.example.com/hash-11.zip',
        11,
        '1.0.11',
        '1.0.0',
        installProgressSpy,
      ),
    ).resolves.toEqual({ status: 'incompatible' });
    expect(installProgressSpy).toHaveBeenCalledWith('install progress');

    await expect(
      service.installBundleFromListItem({
        hash: 'hash-11',
        bundleVersion: 11,
        version: '1.0.11',
        platform: 'android',
        runtimeVersion: '1.0.0',
        releaseNotes: null,
        createdAt: '2026-03-29T00:00:00.000Z',
        downloadUrl: 'https://cdn.example.com/hash-11.zip',
      }),
    ).resolves.toEqual({
      result: { status: 'incompatible' },
      status: '⛔️ No compatible update for this binary',
    });
    expect(mocks.installBundle).toHaveBeenCalledTimes(2);
  });

  it('returns embedded observability context when no OTA bundle is installed', async () => {
    const { service } = loadRuntimeServiceModule({
      pendingState: { hasBundle: false, info: null, pendingApply: false },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    const ctx = await service.getObservabilityContext();
    expect(ctx).toEqual({
      source: 'embedded',
      dist: 'embedded',
      tags: {
        bundle_drop_hash: null,
        bundle_drop_channel: null,
        bundle_drop_version: null,
        bundle_drop_runtime_version: null,
        bundle_drop_platform: null,
      },
      context: null,
    });
  });

  it('returns embedded observability context when the bundle is pending apply', async () => {
    const { service } = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: true,
        info: { hash: 'pending-hash', channelName: 'General', bundleVersion: 5, pendingApply: true, platform: 'android', runtimeVersion: '2.0.0' },
        pendingApply: true,
      },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    const ctx = await service.getObservabilityContext();
    expect(ctx.source).toBe('embedded');
    expect(ctx.dist).toBe('embedded');
    expect(ctx.context).toBeNull();
  });

  it('returns ota observability context with tags when an active bundle is installed', async () => {
    const info = {
      hash: 'abc123',
      channelName: 'General',
      bundleVersion: 12,
      platform: 'android' as const,
      runtimeVersion: '3.0.0',
      pendingApply: false,
      installedAt: '2026-05-08T10:00:00.000Z',
    };
    const { service } = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: true,
        info,
        pendingApply: false,
      },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    const ctx = await service.getObservabilityContext();
    expect(ctx).toEqual({
      source: 'ota',
      dist: 'abc123',
      tags: {
        bundle_drop_hash: 'abc123',
        bundle_drop_channel: 'General',
        bundle_drop_version: '12',
        bundle_drop_runtime_version: '3.0.0',
        bundle_drop_platform: 'android',
      },
      context: info,
    });
  });

  it('returns embedded observability context for sparse bundle info without hash', async () => {
    const info = {
      pendingApply: false,
      installedAt: '2026-05-08T10:00:00.000Z',
    };
    const { service } = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: true,
        info,
        pendingApply: false,
      },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    const ctx = await service.getObservabilityContext();
    expect(ctx).toEqual({
      source: 'embedded',
      dist: 'embedded',
      tags: {
        bundle_drop_hash: null,
        bundle_drop_channel: null,
        bundle_drop_version: null,
        bundle_drop_runtime_version: null,
        bundle_drop_platform: null,
      },
      context: null,
    });
  });

  it('returns ota observability context with null fallbacks for partial bundle info', async () => {
    const info = {
      hash: 'partial-hash',
      pendingApply: false,
    };
    const { service } = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: true,
        info,
        pendingApply: false,
      },
    });

    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    const ctx = await service.getObservabilityContext();
    expect(ctx).toEqual({
      source: 'ota',
      dist: 'partial-hash',
      tags: {
        bundle_drop_hash: 'partial-hash',
        bundle_drop_channel: null,
        bundle_drop_version: null,
        bundle_drop_runtime_version: null,
        bundle_drop_platform: null,
      },
      context: info,
    });
  });

  it('returns embedded observability context when BundleDrop is disabled', async () => {
    const { service } = loadRuntimeServiceModule();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    service.initBundleDrop({ environment: 'production', enabled: false });
    await waitForStartup(service);

    const ctx = await service.getObservabilityContext();
    expect(ctx.source).toBe('embedded');
    expect(ctx.dist).toBe('embedded');
    warnSpy.mockRestore();
  });

  it('calls setOtaEnabledNative(true) when init is called with enabled: true', async () => {
    const { service, mocks } = loadRuntimeServiceModule();
    service.initBundleDrop({ environment: 'production', enabled: true });
    await waitForStartup(service);

    expect(mocks.setOtaEnabledNative).toHaveBeenCalledWith(true);
  });

  it('disables OTA in the native session when init is called with enabled: false', async () => {
    const { service, mocks } = loadRuntimeServiceModule();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    service.initBundleDrop({ environment: 'production', enabled: false });
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.setOtaEnabledNative).toHaveBeenCalledWith(false);
    warnSpy.mockRestore();
  });

  it('calls setOtaEnabledNative(true) by default when enabled is omitted', async () => {
    const { service, mocks } = loadRuntimeServiceModule();
    service.initBundleDrop({ environment: 'production' });
    await waitForStartup(service);

    expect(mocks.setOtaEnabledNative).toHaveBeenCalledWith(true);
  });

  it('waits for native OTA enablement before reading the Android bundle path', async () => {
    let resolveNativeEnable!: () => void;
    const nativeEnablePromise = new Promise<void>(resolve => {
      resolveNativeEnable = resolve;
    });
    const { service, mocks } = loadRuntimeServiceModule({
      setOtaEnabledPromise: nativeEnablePromise,
    });

    service.initBundleDrop({ environment: 'production' });
    const startup = waitForStartup(service);
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.setOtaEnabledNative).toHaveBeenCalledWith(true);
    expect(mocks.getDownloadedBundlePathNative).not.toHaveBeenCalled();

    resolveNativeEnable();
    await startup;

    expect(mocks.getDownloadedBundlePathNative).toHaveBeenCalled();
  });

  it('keeps startup usable with an old native bridge without running OTA', async () => {
    const { service, mocks } = loadRuntimeServiceModule({ nativePipelineAvailable: false });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      service.initBundleDrop({ environment: 'production', policy: 'immediate' });
      await expect(service.checkLatest()).resolves.toEqual({
        response: null, status: 'BundleDrop requires a matching native rebuild',
      });
      await expect(service.downloadUpdate()).resolves.toEqual({ status: 'disabled' });
      await expect(service.applyUpdate()).resolves.toEqual({ status: 'disabled' });
      await expect(service.setStartupChannelOverride('next')).rejects.toThrow('matching native build');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Rebuild and reinstall the app'));
      expect(mocks.checkForUpdate).not.toHaveBeenCalled();
      expect(mocks.nativeOta.stageOtaUpdate).not.toHaveBeenCalled();
      expect(mocks.restartReactNativeNative).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('honors an explicit disable even when the prior binary lacks the OTA pipeline', () => {
    const { service, mocks } = loadRuntimeServiceModule({ nativePipelineAvailable: false });
    service.initBundleDrop({ environment: 'production', enabled: false });
    expect(mocks.setOtaEnabledNative).toHaveBeenCalledWith(false);
    expect(mocks.nativeOta.configureOtaSession).not.toHaveBeenCalled();
  });

  it('getObservabilityContext waits for local startup before reading state', async () => {
    let resolveReconcile!: () => void;
    const reconcilePromise = new Promise<void>(resolve => {
      resolveReconcile = resolve;
    });

    const { service, mocks } = loadRuntimeServiceModule({
      pendingState: {
        hasBundle: true,
        info: { hash: 'startup-hash', channelName: 'General', bundleVersion: 1, pendingApply: false, platform: 'android', runtimeVersion: '1.0.0' },
        pendingApply: false,
      },
    });

    mocks.reconcileAppliedBundleOnLaunch.mockImplementation(async () => {
      await reconcilePromise;
    });

    service.initBundleDrop({ environment: 'production' });

    let contextResolved = false;
    const contextPromise = service.getObservabilityContext().then(ctx => {
      contextResolved = true;
      return ctx;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(contextResolved).toBe(false);

    resolveReconcile();
    const ctx = await contextPromise;
    expect(contextResolved).toBe(true);
    expect(ctx.source).toBe('ota');
    expect(ctx.dist).toBe('startup-hash');
  });

  it('getObservabilityContext does not wait for startup network checks', async () => {
    let resolveCheck!: () => void;
    const waitForCheck = new Promise<void>(resolve => {
      resolveCheck = resolve;
    });
    let resolveCheckStarted!: () => void;
    const checkStarted = new Promise<void>(resolve => {
      resolveCheckStarted = resolve;
    });

    const { service, mocks } = loadRuntimeServiceModule({
      decision: { action: 'NOOP' },
      waitForCheck,
      onCheckStarted: resolveCheckStarted,
      pendingState: {
        hasBundle: true,
        info: {
          hash: 'local-ready-hash',
          channelName: 'General',
          bundleVersion: 6,
          pendingApply: false,
          platform: 'android',
          runtimeVersion: '1.0.0',
        },
        pendingApply: false,
      },
    });

    service.initBundleDrop({ environment: 'production', checkOnly: true });

    let fullStartupResolved = false;
    const fullStartupPromise = waitForStartup(service).then(() => {
      fullStartupResolved = true;
    });

    await checkStarted;

    expect(mocks.checkForUpdate).toHaveBeenCalledTimes(1);
    expect(() => service.setChannel('Beta')).toThrow('Another update flow is already in progress');

    await expect(service.getObservabilityContext()).resolves.toMatchObject({
      source: 'ota',
      dist: 'local-ready-hash',
    });
    expect(fullStartupResolved).toBe(false);

    resolveCheck();
    await fullStartupPromise;

    expect(fullStartupResolved).toBe(true);
  });

  it('runtime update APIs wait for full startup before entering manager calls', async () => {
    let resolveStartupCheck!: () => void;
    const waitForCheck = new Promise<void>(resolve => {
      resolveStartupCheck = resolve;
    });
    let resolveCheckStarted!: () => void;
    const checkStarted = new Promise<void>(resolve => {
      resolveCheckStarted = resolve;
    });

    const { service, mocks } = loadRuntimeServiceModule({
      decision: { action: 'NOOP' },
      waitForCheck,
      onCheckStarted: resolveCheckStarted,
    });

    service.initBundleDrop({ environment: 'production', checkOnly: true });
    await checkStarted;

    const checkLatestPromise = service.checkLatest();

    await Promise.resolve();
    expect(mocks.checkForUpdate).toHaveBeenCalledTimes(1);

    resolveStartupCheck();

    await expect(checkLatestPromise).resolves.toEqual({
      response: { action: 'NOOP' },
      status: '✅ You have the latest version',
    });
    expect(mocks.checkForUpdate).toHaveBeenCalledTimes(2);
  });

  it('keeps observability tied to the launched bundle when server rollback changes stored metadata', async () => {
    const runningInfo = {
      hash: 'running-hash',
      channelName: 'General',
      bundleVersion: 10,
      pendingApply: false,
      platform: 'android' as const,
      runtimeVersion: '1.0.0',
    };
    const rolledBackInfo = {
      hash: 'rolled-back-hash',
      channelName: 'General',
      bundleVersion: 9,
      pendingApply: false,
      platform: 'android' as const,
      runtimeVersion: '1.0.0',
    };

    const { service, mocks } = loadRuntimeServiceModule({
      decision: {
        action: 'ROLLBACK',
        reason: 'CURRENT_REVOKED_NO_SAFE_TARGET',
      },
    });

    mocks.getUpdateState
      .mockResolvedValueOnce({
        hasBundle: true,
        info: runningInfo,
        pendingApply: false,
      })
      .mockResolvedValueOnce({
        hasBundle: true,
        info: runningInfo,
        pendingApply: false,
      })
      .mockResolvedValue({
        hasBundle: true,
        info: rolledBackInfo,
        pendingApply: false,
      });

    service.initBundleDrop({ environment: 'production', checkOnly: true });
    await waitForStartup(service);

    expect(mocks.rollbackStartupBundle).toHaveBeenCalledTimes(1);

    await expect(service.getObservabilityContext()).resolves.toEqual({
      source: 'ota',
      dist: 'running-hash',
      tags: {
        bundle_drop_hash: 'running-hash',
        bundle_drop_channel: 'General',
        bundle_drop_version: '10',
        bundle_drop_runtime_version: '1.0.0',
        bundle_drop_platform: 'android',
      },
      context: runningInfo,
    });
  });

  it('returns embedded observability context when getObservabilityContext runs before init', async () => {
    const { service } = loadRuntimeServiceModule();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const ctx = await service.getObservabilityContext();
      expect(ctx).toEqual({
        source: 'embedded',
        dist: 'embedded',
        tags: {
          bundle_drop_hash: null,
          bundle_drop_channel: null,
          bundle_drop_version: null,
          bundle_drop_runtime_version: null,
          bundle_drop_platform: null,
        },
        context: null,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });
});
