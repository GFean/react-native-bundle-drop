import type { BundleInfo } from '../bundleInfo';
import {
  readBundleInfo,
} from '../bundleInfo';
import type { BundleListItem, UpdateCheckResponse } from '../api/types';
import { BUNDLE_DROP_ROOT, config as projectConfig, defaultChannel } from '../context';
import { isRuntimeDeliveryConfigured } from '../loadConfig';
import { normalizeProjectChannel } from '../projectStartupOptions';
import {
  getDownloadedBundlePathNative,
  getStartupRecoverySelectedHashNative,
  isBundleDropNativeAvailable,
  isExpoOtaStartupEnabledNative,
  restartReactNativeNative,
  setOtaEnabledNative,
  warnIfStartupRecoveryUnavailableNative,
} from '../native/bundleDropNative';
import {
  configureOtaSessionNative,
  hasNativeOtaPipeline,
  NATIVE_OTA_CAPABILITY_WARNING,
  readStagedOtaUpdateNative,
  setOtaSessionChannelNative,
  setStartupChannelOverrideNative,
  subscribeOtaProgressNative,
  type OtaProgress,
  type OtaSession,
} from '../native/ota';
import { readCurrentBundleHash } from '../fs/bundlePointer';
import type { DownloadUpdateResult } from '../manager/downloadAndInstall';
import {
  downloadUpdate as downloadUpdateInternal,
  installBundle as installBundleInternal,
} from '../manager/downloadAndInstall';
import {
  getAvailableBundles as getAvailableBundlesInternal,
  getAvailableChannels as getAvailableChannelsInternal,
  checkForUpdate as checkForUpdateInternal,
} from '../manager/updateCheck';
import {
  readStartupRecoveryState,
  reconcileStartupRecovery,
  reportActiveBundleHealthy,
  rollbackStartupBundle,
} from '../manager/rollbackState';
import type { ApplyUpdateResult } from '../manager/updateState';
import {
  clearPendingRollback,
  isPendingRollbackCurrent,
  readPendingRollback,
  stageRollback,
} from '../manager/pendingRollback';
import {
  applyUpdate as applyUpdateInternal,
  getUpdateState as getUpdateStateInternal,
  reconcileAppliedBundleOnLaunch,
} from '../manager/updateState';
import type { AvailableBundlesPage, GetAvailableBundlesOptions } from '../manager/updateCheck';
import type { UpdatePhase } from '../types';
import {
  assertBundleDropInitialized,
  getBundleDropRuntimeConfig,
  getBundleDropRuntimeConfigOrWarn,
  initializeBundleDropRuntime,
  setBundleDropChannel,
  type BundleDropInitOptions,
} from './initState';

const DEFAULT_STATUS = 'Click the button to check for updates';
const DISABLED_STATUS = 'BundleDrop is disabled';
const NATIVE_OTA_UNAVAILABLE_STATUS = 'BundleDrop requires a matching native rebuild';
const EXPO_DEVELOPMENT_FALLBACK_WARNING =
  '[BundleDrop] OTA startup is unavailable in this Expo runtime. ' +
  'Expo Go and standard Debug/development-client builds keep Metro priority, so OTA features are disabled. ' +
  'Use a non-Debug/Release native build to test Bundle Drop updates.';
const CURRENT_REVOKED_ROLLBACK_REASONS = new Set([
  'CURRENT_REVOKED_NO_COMPATIBLE_TARGET',
  'CURRENT_REVOKED_NO_SAFE_TARGET',
  'CURRENT_REVOKED_ORIGIN_UNAVAILABLE',
]);
const MANAGED_LIST_INSTALL_NOT_AUTHORIZED_STATUS =
  '⚠️ Selected bundle is not authorized by the current runtime delivery decision';
const MANAGED_DIRECT_INSTALL_NOT_AUTHORIZED_STATUS =
  '⚠️ Direct URL installs are unavailable with managed runtime delivery; use downloadUpdate or a bundle-list item';

type BundleDropRuntimeSnapshot = {
  status: string;
  isBusy: boolean;
  updatePhase: UpdatePhase;
  isEnabled: boolean;
  channelName: string;
  installedInfo: BundleInfo | null;
  pendingApply: boolean;
  hasBundle: boolean;
  availableChannels: string[];
};

type StatusHandler = (status: string) => void;
type DownloadAndStageResult = { result: DownloadUpdateResult; status?: string };
type ApplyAndRefreshResult = { result: ApplyUpdateResult; status?: string };
type CheckLatestResult = { response: UpdateCheckResponse | null; status?: string };
type LocalStartupState = {
  bundlePath: string | null;
};

let updateFlowActive = false;
let startupPromise: Promise<void> | null = null;
let localStartupPromise: Promise<LocalStartupState> | null = null;
let runtimeRestartRequested = false;
let activeBundleInfoForObservability: BundleInfo | null = null;
let nativeOtaSession: Promise<OtaSession> | null = null;
let nativeSessionChanges: Promise<void> = Promise.resolve();
let startupOverrideRollbackCleanupPending = false;
let otaProgressSubscription: ReturnType<typeof subscribeOtaProgressNative>;
let nativeStartupPhase: UpdatePhase = 'idle';
let nativeStartupSessionReady = false;
let startupProgressBeforeSession: OtaProgress | undefined;
let bridgeStatusHandler: StatusHandler | undefined;
let hasWarnedAboutExpoDevelopmentFallback = false;
let snapshot: BundleDropRuntimeSnapshot = {
  status: DISABLED_STATUS,
  isBusy: false,
  updatePhase: 'idle',
  isEnabled: false,
  channelName: defaultChannel,
  installedInfo: null,
  pendingApply: false,
  hasBundle: false,
  availableChannels: [],
};

const listeners = new Set<() => void>();

function emitChange() {
  listeners.forEach(listener => listener());
}

function patchSnapshot(partial: Partial<BundleDropRuntimeSnapshot>) {
  snapshot = {
    ...snapshot,
    ...partial,
  };
  emitChange();
}

function setDisabledSnapshot(channelName = snapshot.channelName, status = DISABLED_STATUS) {
  patchSnapshot({
    status,
    isBusy: false,
    updatePhase: 'idle',
    isEnabled: false,
    channelName,
    installedInfo: null,
    pendingApply: false,
    hasBundle: false,
    availableChannels: [],
  });
}

function emitStatus(status: string, extraStatusHandler?: StatusHandler) {
  patchSnapshot({ status });
  getBundleDropRuntimeConfig()?.onStatusUpdate?.(status);
  extraStatusHandler?.(status);
}

function getConfiguredRuntime(extraStatusHandler?: StatusHandler) {
  const runtime = getBundleDropRuntimeConfigOrWarn();

  if (!runtime) {
    setDisabledSnapshot();
    extraStatusHandler?.(DISABLED_STATUS);
    return null;
  }

  return runtime;
}

function getEnabledRuntime(extraStatusHandler?: StatusHandler) {
  const runtime = getConfiguredRuntime(extraStatusHandler);
  if (!runtime) return null;
  if (runtime.enabled && hasNativeOtaPipeline) return runtime;
  setDisabledSnapshot(runtime.channelName, runtime.enabled ? NATIVE_OTA_UNAVAILABLE_STATUS : DISABLED_STATUS);
  runtime.onStatusUpdate?.(snapshot.status);
  extraStatusHandler?.(snapshot.status);
  return null;
}

function isSameStatus(current: string | undefined, next: string | undefined): boolean {
  return !!current && current === next;
}

function isCurrentRevokedRollback(reason?: string): boolean {
  return !!reason && CURRENT_REVOKED_ROLLBACK_REASONS.has(reason);
}

function getCheckStatus(response: UpdateCheckResponse | null): string {
  if (!response) return '⚠️ Unable to check for updates. Try again.';
  if (response.skippedFailedBundle) {
    return '✅ Current bundle retained; requested update previously failed on this device';
  }
  if (response.action === 'ROLLBACK') {
    if (!response.reason) {
      return '↩️ Rollback requested';
    }

    return `↩️ Rollback requested: ${response.reason}`;
  }
  if (response.incompatible) {
    return '⛔️ No compatible update for this binary';
  }
  if (response.action === 'NOOP') {
    const edgeStatus = getEdgeDecisionStatus(response.reason);
    if (edgeStatus) return edgeStatus;
    return '✅ You have the latest version';
  }
  return response.bundleVersion
    ? `⬇️ Update available (v${response.bundleVersion})`
    : '⬇️ Update available';
}

function getEdgeDecisionStatus(reason?: string): string | undefined {
  switch (reason) {
    case 'EDGE_GENERATION_UNAVAILABLE':
    case 'EDGE_MANIFEST_UNAVAILABLE':
      return '⏳ Update check deferred';
    case 'INVALID_CHANNEL':
      return '⚠️ Bundle Drop channel is invalid';
  }
}

function getDownloadStatus(result: DownloadUpdateResult): string | undefined {
  if (result.status === 'disabled') return DISABLED_STATUS;
  if (result.status === 'upToDate') {
    const edgeStatus = getEdgeDecisionStatus(result.reason);
    if (edgeStatus) return edgeStatus;
    return result.skippedFailedBundle
      ? '✅ Current bundle retained; requested update previously failed on this device'
      : '✅ You have the latest version';
  }
  if (result.status === 'rollback') {
    if (!result.reason) {
      return '↩️ Rollback requested';
    }

    return `↩️ Rollback requested: ${result.reason}`;
  }
  if (result.status === 'incompatible') return '⛔️ No compatible update for this binary';
  return '✅ Update downloaded. Will apply on next launch or when you call applyUpdate.';
}

function getApplyStatus(result: ApplyUpdateResult): string | undefined {
  return result.status === 'applied'
    ? '✅ Update applied, reloading...'
    : result.status === 'noBundle'
      ? '⚠️ No downloaded bundle to apply'
      : result.status === 'blocked'
        ? result.reason === 'ROLLBACK_REVALIDATION_FAILED'
          ? '⚠️ Rollback decision changed or could not be revalidated; check for updates again'
          : '⚠️ Update previously failed on this device'
        : 'ℹ️ Bundle already applied';
}

function requestRuntimeRestart() {
  runtimeRestartRequested = true;
  restartReactNativeNative();
}

function queueNativeSessionChange<T>(change: () => Promise<T>): Promise<T> {
  const result = nativeSessionChanges.catch(() => {}).then(change);
  nativeSessionChanges = result.then(() => {});
  // Channel setters can have sync callers. An OTA action still sees this rejection.
  void nativeSessionChanges.catch(() => {});
  return result;
}

function listenForNativeOtaProgress() {
  otaProgressSubscription ??= subscribeOtaProgressNative(onNativeOtaProgress);
}

function onNativeOtaProgress(progress: OtaProgress): void {
  const { phase, status, channelName, source } = progress;
  const runtime = getBundleDropRuntimeConfig();
  if (!runtime?.enabled) return;
  if (source === 'startup' && !nativeStartupSessionReady) {
    startupProgressBeforeSession = progress;
    return;
  }
  if (channelName && channelName !== runtime.channelName) return;
  if (source === 'startup') {
    nativeStartupPhase = phase;
    if (updateFlowActive) return;
    patchSnapshot({ updatePhase: phase, isBusy: phase !== 'idle' });
    if (status) emitStatus(status);
    if (phase === 'idle') void refreshState().catch(logStateRefreshFailure);
  } else if (updateFlowActive && phase !== 'idle') {
    patchSnapshot({ updatePhase: phase });
    if (status) bridgeStatusHandler?.(status);
  }
}

function logStateRefreshFailure(error: unknown): void {
  console.warn('⚠️ Failed to refresh BundleDrop update state:', error);
}

async function withOtaProgress<T>(onStatusUpdate: StatusHandler | undefined, run: () => Promise<T>): Promise<T> {
  bridgeStatusHandler = onStatusUpdate;
  try {
    return await run();
  } finally {
    bridgeStatusHandler = undefined;
  }
}

function checkChannelForUpdate(channelName: string, onStatusUpdate?: StatusHandler, automatic = false) {
  patchSnapshot({ updatePhase: 'checking' });
  return withOtaProgress(onStatusUpdate, () => checkForUpdateInternal(channelName, onStatusUpdate, automatic));
}

function stageUpdate(channelName: string, onStatusUpdate: StatusHandler, decision?: UpdateCheckResponse, automatic = false) {
  return withOtaProgress(onStatusUpdate, () => downloadUpdateInternal(
    { channelName, onDownloadStart: startDownloading, ...(decision ? { decision } : {}), ...(automatic ? { automatic } : {}) },
    onStatusUpdate,
  ));
}

function startDownloading() {
  patchSnapshot({ updatePhase: 'downloading' });
}

function startApplying() {
  patchSnapshot({ updatePhase: 'applying' });
}

function applyStagedBundle(onStatusUpdate: StatusHandler): Promise<ApplyUpdateResult> {
  return applyUpdateInternal(onStatusUpdate, () => {
    runtimeRestartRequested = true;
  }, startApplying);
}

async function applyAuthoritativeRollback(reason?: string): Promise<ApplyUpdateResult> {
  startApplying();
  const result = await rollbackStartupBundle(isCurrentRevokedRollback(reason));
  if (!result) return { status: 'blocked', reason: 'ROLLBACK_REVALIDATION_FAILED' };
  // A bookkeeping failure must not prevent confirmed-revocation recovery.
  await clearPendingRollback().catch(error => {
    console.warn('⚠️ Failed to clear pending BundleDrop rollback:', error);
  });
  if (result.rolledBack) {
    requestRuntimeRestart();
    return { status: 'applied' };
  }
  return { status: 'alreadyApplied' };
}

async function handleDownloadRollback(result: DownloadUpdateResult): Promise<DownloadUpdateResult> {
  if (result.status !== 'rollback') {
    await clearPendingRollback();
    return result;
  }
  const runtime = assertBundleDropInitialized();
  if (runtime.policy === 'manual' && !isCurrentRevokedRollback(result.reason)) {
    await stageRollback(runtime.channelName, result.reason);
    return { ...result, pendingApply: true };
  }
  await applyAuthoritativeRollback(result.reason);
  return result;
}

async function applyPendingRollback(): Promise<ApplyUpdateResult | null> {
  const intent = await readPendingRollback();
  if (!intent) return null;
  const runtime = assertBundleDropInitialized();
  if (!await isPendingRollbackCurrent(intent, runtime.channelName)) {
    await clearPendingRollback();
    return { status: 'blocked', reason: 'ROLLBACK_REVALIDATION_FAILED' };
  }
  // Refresh authority before native atomically selects and verifies the fallback.
  const decision = await checkChannelForUpdate(runtime.channelName);
  if (decision?.action === 'ROLLBACK' && isCurrentRevokedRollback(decision.reason)) {
    return applyAuthoritativeRollback(decision.reason);
  }
  if (decision?.action !== 'ROLLBACK' || decision.reason !== intent.reason) {
    if (decision) await clearPendingRollback();
    return { status: 'blocked', reason: 'ROLLBACK_REVALIDATION_FAILED' };
  }
  // A native recovery or another selection may have happened during the check.
  if (!await isPendingRollbackCurrent(intent, runtime.channelName)) {
    await clearPendingRollback();
    return { status: 'blocked', reason: 'ROLLBACK_REVALIDATION_FAILED' };
  }
  return applyAuthoritativeRollback(decision.reason);
}

async function markActiveCandidateHealthy(): Promise<boolean> {
  const markedHealthy = await reportActiveBundleHealthy();
  if (markedHealthy) {
    await refreshState();
  }
  return markedHealthy;
}

async function refreshState(cached?: {
  bundleInfo?: BundleInfo | null;
  bundlePath?: string | null;
}) {
  const [active, staged] = await Promise.all([
    getUpdateStateInternal(cached),
    readStagedOtaUpdateNative(),
  ]);
  const state = staged
    ? { hasBundle: true, info: staged.info, pendingApply: true }
    : { ...active, info: active.hasBundle ? active.info : null };
  const intent = await readPendingRollback();
  const pendingRollback = !!intent &&
    await isPendingRollbackCurrent(intent, assertBundleDropInitialized().channelName);
  const pendingApply = state.pendingApply || pendingRollback;
  patchSnapshot({
    installedInfo: state.info || null,
    pendingApply,
    hasBundle: state.hasBundle,
  });
  // Startup automatic bundle application must never consume a manual rollback intent.
  return { ...state, pendingApply, ...(pendingRollback ? { pendingRollback: true } : {}) };
}

async function withBusy<T>(fn: () => Promise<T>): Promise<T> {
  if (updateFlowActive) {
    throw new Error('Another update flow is already in progress');
  }

  updateFlowActive = true;
  patchSnapshot({ isBusy: true });

  try {
    const result = await fn();
    await refreshState();
    return result;
  } finally {
    updateFlowActive = false;
    patchSnapshot({ isBusy: nativeStartupPhase !== 'idle', updatePhase: nativeStartupPhase });
  }
}

async function waitForStartupIfNeeded(): Promise<void> {
  await startupPromise;
  await nativeSessionChanges;
}

async function waitForLocalStartupIfNeeded(): Promise<void> {
  try {
    await localStartupPromise;
  } catch {
    activeBundleInfoForObservability = null;
  }
}

async function runLocalStartupFlow(localVerificationDeferred?: boolean): Promise<LocalStartupState> {
  if (localVerificationDeferred) {
    await refreshState({ bundleInfo: null, bundlePath: null });
    return { bundlePath: null };
  }
  const selectedHash = getStartupRecoverySelectedHashNative();
  const selectedPath = selectedHash === undefined
    ? getDownloadedBundlePathNative()
    : Promise.resolve(selectedHash && `${BUNDLE_DROP_ROOT}/bundles/${selectedHash}/main.jsbundle`);
  const [bundleInfo, bundlePath, currentHash, recoveryState] = await Promise.all([
    readBundleInfo(),
    selectedPath,
    selectedHash === undefined ? readCurrentBundleHash() : Promise.resolve(selectedHash),
    readStartupRecoveryState(),
  ]);

  void reconcileStartupRecovery(recoveryState, bundleInfo).catch(error => {
    console.warn('⚠️ Failed to reconcile BundleDrop startup recovery telemetry:', error);
  });
  const reconciledBundleInfo = await reconcileAppliedBundleOnLaunch({
    bundleInfo,
    bundlePath,
    currentHash,
  });
  await refreshState({ bundleInfo: reconciledBundleInfo, bundlePath });
  const state = await getUpdateStateInternal({
    bundleInfo: reconciledBundleInfo,
    bundlePath,
  });
  activeBundleInfoForObservability = state.hasBundle ? state.info || null : null;

  return { bundlePath };
}

async function runStartupFlow() {
  const statusCb: StatusHandler = status => emitStatus(status);

  localStartupPromise = (async () => {
    const session = await nativeOtaSession;
    if (session?.startupPending) {
      nativeStartupPhase = session.startupPhase ?? 'checking';
    }
    if (session?.startupChannel) {
      const runtime = setBundleDropChannel(session.startupChannel);
      patchSnapshot({ channelName: runtime.channelName });
    }
    nativeStartupSessionReady = true;
    if (startupProgressBeforeSession) {
      onNativeOtaProgress(startupProgressBeforeSession);
      startupProgressBeforeSession = undefined;
    }
    return runLocalStartupFlow(session?.startupLocalVerificationDeferred);
  })();
  const { bundlePath } = await localStartupPromise;
  if ((await nativeOtaSession)?.startupCheckOwned) return;

  const runtime = assertBundleDropInitialized();
  const pendingState = await refreshState({ bundlePath });

  if (pendingState.pendingApply && !pendingState.pendingRollback && !runtime.checkOnly) {
    if (runtime.policy === 'immediate') {
      emitStatus('♻️ Applying previously downloaded update...');
      const applied = await applyStagedBundle(statusCb);
      if (applied.status === 'applied') {
        return;
      }
    }

    if (runtime.policy === 'on-next-launch') {
      emitStatus('✅ Update downloaded; will apply on next launch.');
      return;
    }
  }

  if (runtime.policy === 'manual' && !runtime.checkOnly) {
    return;
  }

  const decision = await checkChannelForUpdate(runtime.channelName, statusCb, runtime.policy !== 'manual');
  const finalStatus = getCheckStatus(decision);
  if (!isSameStatus(snapshot.status, finalStatus)) {
    emitStatus(finalStatus);
  }

  if (!decision) return;

  if (decision.action === 'ROLLBACK') {
    if (!isCurrentRevokedRollback(decision.reason) && (runtime.policy === 'manual' || runtime.checkOnly)) {
      return;
    }
    emitStatus('↩️ Server requested rollback...');
    await applyAuthoritativeRollback(decision.reason);
    return;
  }

  if (decision.action === 'NOOP' || runtime.policy === 'manual' || runtime.checkOnly) {
    return;
  }

  const downloadUrl = decision.mode === 'patch'
    ? decision.fallback?.downloadUrl
    : decision.downloadUrl;

  if ((!downloadUrl && !decision.runtimeDelivery) || !decision.hash) {
    emitStatus('⚠️ Update available but missing download URL');
    return;
  }

  const downloadResult = await stageUpdate(runtime.channelName, statusCb, decision, true);

  if (downloadResult.status === 'rollback') {
    emitStatus('↩️ Server requested rollback...');
    await applyAuthoritativeRollback(downloadResult.reason);
    return;
  }

  if (runtime.policy === 'on-next-launch') {
    if (downloadResult.status === 'staged') {
      emitStatus('✅ Update downloaded for next launch');
      return;
    }

    const nextStatus = getDownloadStatus(downloadResult);
    if (nextStatus) emitStatus(nextStatus);
    return;
  }

  if (downloadResult.status === 'staged') {
    await applyStagedBundle(statusCb);
    return;
  }

  const nextStatus = getDownloadStatus(downloadResult);
  if (nextStatus) emitStatus(nextStatus);
}

function ensureStartupFlow() {
  startupPromise = withBusy(async () => {
    await runStartupFlow();
  })
    .catch(error => {
      console.error('❌ BundleDrop startup failed:', error);
      emitStatus('⚠️ Failed to initialize BundleDrop');
    })
    .finally(() => {
      startupPromise = null;
    });

  return startupPromise;
}

/**
 * Initialize the singleton BundleDrop runtime for the current app process.
 *
 * Call this once during app startup, typically from `index.js`, before using
 * `useBundleDrop()` or any OTA runtime APIs.
 */
export function initBundleDrop(options: BundleDropInitOptions): void {
  const useExpoDevelopmentFallback =
    options.enabled !== false &&
    projectConfig.projectType === 'expo' &&
    ((typeof __DEV__ !== 'undefined' && __DEV__) ||
      (isBundleDropNativeAvailable() && hasNativeOtaPipeline)) &&
    !isExpoOtaStartupEnabledNative();

  if (useExpoDevelopmentFallback && !hasWarnedAboutExpoDevelopmentFallback) {
    hasWarnedAboutExpoDevelopmentFallback = true;
    console.warn(EXPO_DEVELOPMENT_FALLBACK_WARNING);
  }

  const { alreadyInitialized, config } = initializeBundleDropRuntime(
    useExpoDevelopmentFallback ? { ...options, enabled: false } : options,
  );
  if (!alreadyInitialized) {
    runtimeRestartRequested = false;
    activeBundleInfoForObservability = null;
    if (config.enabled && hasNativeOtaPipeline) {
      warnIfStartupRecoveryUnavailableNative();
    }
  }

  // Explicit app enablement persists across cold starts. Implicit Expo Debug
  // suppression is local to this process and must not disable the Release app.
  if (!useExpoDevelopmentFallback && !alreadyInitialized) {
    if (hasNativeOtaPipeline) {
      const explicitChannel = normalizeProjectChannel(options.channelName) !== null;
      listenForNativeOtaProgress();
      nativeOtaSession = queueNativeSessionChange(() => configureOtaSessionNative({
        channelName: config.channelName,
        explicitChannel,
        enabled: config.enabled,
      })).then(session => explicitChannel ? { ...session, startupChannel: undefined } : session);
      void nativeOtaSession.catch(logStateRefreshFailure);
    } else if (config.enabled) {
      console.warn(NATIVE_OTA_CAPABILITY_WARNING);
    } else {
      void setOtaEnabledNative(false);
    }
  }

  if (!config.enabled || !hasNativeOtaPipeline) {
    const status = config.enabled ? NATIVE_OTA_UNAVAILABLE_STATUS : DISABLED_STATUS;
    setDisabledSnapshot(config.channelName, status);
    if (config.enabled) config.onStatusUpdate?.(status);
    return;
  }

  patchSnapshot({ channelName: config.channelName, isEnabled: true });
  if (!alreadyInitialized) {
    patchSnapshot({ status: DEFAULT_STATUS });
    void ensureStartupFlow();
  }
}

/**
 * Change the active runtime channel used by singleton OTA actions such as checks,
 * downloads, and installs triggered through `useBundleDrop()` or named exports.
 */
export function setChannel(channelName: string): void {
  const runtime = getConfiguredRuntime();
  if (!runtime) {
    return;
  }

  if (updateFlowActive) {
    throw new Error('Another update flow is already in progress');
  }

  const nextRuntime = setBundleDropChannel(channelName);
  if (nativeOtaSession && nextRuntime.channelName !== runtime.channelName) {
    nativeStartupPhase = 'idle';
    void queueNativeSessionChange(async () => {
      await setOtaSessionChannelNative(nextRuntime.channelName);
      await clearPendingRollback();
      startupOverrideRollbackCleanupPending = false;
    }).then(
      () => nextRuntime.enabled ? refreshState() : undefined,
      logStateRefreshFailure,
    ).catch(logStateRefreshFailure);
  }
  patchSnapshot({
    channelName: nextRuntime.channelName,
    isEnabled: nextRuntime.enabled && hasNativeOtaPipeline,
    status: nextRuntime.enabled
      ? hasNativeOtaPipeline ? DEFAULT_STATUS : NATIVE_OTA_UNAVAILABLE_STATUS
      : DISABLED_STATUS,
    ...(hasNativeOtaPipeline ? { isBusy: false, updatePhase: 'idle' } : {}),
  });
}

/**
 * Save an explicit OTA channel for later native launches, or clear it with null.
 * Clearing an override restores the configured native channel and launch policy.
 * If no explicit override is saved, null leaves the startup scope unchanged.
 */
export async function setStartupChannelOverride(channelName: string | null): Promise<void> {
  const normalized = normalizeProjectChannel(channelName);
  if (channelName !== null && normalized === null) {
    throw new Error('BundleDrop.setStartupChannelOverride(...) requires a non-empty channel name or null.');
  }
  const changed = await queueNativeSessionChange(async () => {
    const overrideChanged = await setStartupChannelOverrideNative(normalized);
    if (normalized === null && !overrideChanged && !startupOverrideRollbackCleanupPending) return false;
    startupOverrideRollbackCleanupPending = true;
    await clearPendingRollback();
    startupOverrideRollbackCleanupPending = false;
    return true;
  });
  if (changed && getBundleDropRuntimeConfig()?.enabled) await refreshState();
}

/**
 * Read the current active runtime channel.
 */
export function getChannelName(): string {
  return getConfiguredRuntime()?.channelName ?? snapshot.channelName;
}

export function subscribeBundleDropState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getBundleDropSnapshot(): BundleDropRuntimeSnapshot {
  return snapshot;
}

export function isUpdateFlowActive(): boolean {
  return updateFlowActive;
}

/**
 * Resolve update metadata from the server without downloading anything.
 */
export async function checkLatest(extraStatusHandler?: StatusHandler): Promise<CheckLatestResult> {
  const runtime = getEnabledRuntime(extraStatusHandler);
  if (!runtime) {
    return { response: null, status: snapshot.status };
  }
  await waitForStartupIfNeeded();

  return withBusy(async () => {
    const response = await checkChannelForUpdate(assertBundleDropInitialized().channelName, status =>
      emitStatus(status, extraStatusHandler)
    );
    const status = getCheckStatus(response);
    if (!isSameStatus(snapshot.status, status)) {
      emitStatus(status, extraStatusHandler);
    }
    return { response, status };
  });
}

/**
 * Resolve, download, and stage the latest compatible update for the active runtime channel.
 */
export async function downloadAndStage(extraStatusHandler?: StatusHandler): Promise<DownloadAndStageResult> {
  const runtime = getEnabledRuntime(extraStatusHandler);
  if (!runtime) {
    return { result: { status: 'disabled' }, status: snapshot.status };
  }
  await waitForStartupIfNeeded();

  return withBusy(async () => {
    patchSnapshot({ updatePhase: 'checking' });
    const { channelName } = assertBundleDropInitialized();
    const statusHandler = (status: string) => emitStatus(status, extraStatusHandler);
    const downloadResult = await stageUpdate(channelName, statusHandler);
    const result = await handleDownloadRollback(downloadResult);
    const status = getDownloadStatus(result);
    if (status) {
      emitStatus(status, extraStatusHandler);
    }
    return { result, status };
  });
}

/**
 * Apply a previously staged bundle immediately by restarting the React Native bridge.
 */
export async function applyDownloadedUpdate(
  extraStatusHandler?: StatusHandler,
): Promise<ApplyAndRefreshResult> {
  if (!getEnabledRuntime(extraStatusHandler)) {
    return { result: { status: 'disabled' }, status: snapshot.status };
  }
  await waitForStartupIfNeeded();

  return withBusy(async () => {
    const result = await applyPendingRollback() ?? await applyStagedBundle(
      status => emitStatus(status, extraStatusHandler),
    );
    const status = getApplyStatus(result);
    if (status) {
      emitStatus(status, extraStatusHandler);
    }
    return { result, status };
  });
}

/**
 * Mark the currently running OTA candidate healthy for this device.
 */
export async function reportHealthy(): Promise<void> {
  const runtime = getConfiguredRuntime();
  if (!runtime?.enabled) {
    return;
  }
  if (runtimeRestartRequested) {
    return;
  }
  await markActiveCandidateHealthy();
}

/**
 * Fetch the list of public channel names available for the configured project.
 */
export async function fetchAvailableChannels(): Promise<string[]> {
  if (!getEnabledRuntime()) {
    return [];
  }

  try {
    const availableChannels = await getAvailableChannelsInternal();
    patchSnapshot({ availableChannels });
    return availableChannels;
  } catch (error) {
    emitStatus('⚠️ Unable to fetch channels.');
    return [];
  }
}

/**
 * Fetch a paginated list of bundles for a channel. Defaults to the active runtime channel.
 */
export async function fetchAvailableBundles(
  options?: GetAvailableBundlesOptions,
): Promise<AvailableBundlesPage> {
  const runtime = getEnabledRuntime();
  if (!runtime) {
    return { items: [], nextCursor: null, hasMore: false };
  }

  try {
    await waitForLocalStartupIfNeeded();
    return await getAvailableBundlesInternal({
      ...options,
      channelName: options?.channelName ?? assertBundleDropInitialized().channelName,
    });
  } catch (error) {
    emitStatus('⚠️ Unable to fetch bundles.');
    return { items: [], nextCursor: null, hasMore: false };
  }
}

/**
 * Download and stage a specific bundle returned by `fetchAvailableBundles()`.
 */
export async function installBundleFromListItem(
  bundle: BundleListItem,
): Promise<DownloadAndStageResult> {
  const runtime = getEnabledRuntime();
  if (!runtime) {
    return { result: { status: 'disabled' }, status: snapshot.status };
  }
  await waitForStartupIfNeeded();

  const downloadUrl = bundle.downloadUrl;
  if (!downloadUrl) {
    const status = '⚠️ Bundle is not downloadable (expired or unavailable)';
    emitStatus(status);
    return { result: { status: 'incompatible' }, status };
  }

  return withBusy(async () => {
    const { channelName } = assertBundleDropInitialized();
    const resolvedDecision = await checkChannelForUpdate(channelName, emitStatus).catch(
      () => null,
    );
    const usesManagedRuntimeDelivery = isRuntimeDeliveryConfigured(projectConfig.runtimeDelivery);
    const canUseResolvedTransport =
      resolvedDecision?.action === 'INSTALL' &&
      (resolvedDecision.bundleHash ?? resolvedDecision.hash) === bundle.hash;

    if (usesManagedRuntimeDelivery && resolvedDecision?.action === 'ROLLBACK') {
      const result = await handleDownloadRollback({
        status: 'rollback',
        reason: resolvedDecision.reason,
      });
      const status = getDownloadStatus(result);
      if (status) emitStatus(status);
      return { result, status };
    }

    if (usesManagedRuntimeDelivery && !canUseResolvedTransport) {
      emitStatus(MANAGED_LIST_INSTALL_NOT_AUTHORIZED_STATUS);
      return {
        result: { status: 'incompatible' },
        status: MANAGED_LIST_INSTALL_NOT_AUTHORIZED_STATUS,
      };
    }

    const staged = canUseResolvedTransport
      ? await stageUpdate(channelName, emitStatus, resolvedDecision)
      : await withOtaProgress(emitStatus, () => installBundleInternal(
        bundle.hash,
        downloadUrl,
        bundle.bundleVersion,
        bundle.version,
        bundle.runtimeVersion,
        { channelName, onStatusUpdate: emitStatus, onDownloadStart: startDownloading },
      ));
    const result = await handleDownloadRollback(staged);

    if (result.status === 'staged') {
      const status = `✅ v${bundle.bundleVersion} downloaded. Will apply on next launch or when you call applyUpdate.`;
      emitStatus(status);
      return { result, status };
    }

    const status = getDownloadStatus(result);
    if (status) emitStatus(status);
    return { result, status };
  });
}

/**
 * Read locally stored metadata for the currently downloaded or applied bundle.
 */
export async function getInstalledBundleInfo(): Promise<BundleInfo | null> {
  if (!getEnabledRuntime()) {
    return null;
  }
  const state = await refreshState();
  return state.info || null;
}

export type ObservabilityContext = {
  source: 'embedded' | 'ota';
  dist: string;
  tags: {
    bundle_drop_hash: string | null;
    bundle_drop_channel: string | null;
    bundle_drop_version: string | null;
    bundle_drop_runtime_version: string | null;
    bundle_drop_platform: string | null;
  };
  context: BundleInfo | null;
};

function getEmbeddedObservabilityContext(): ObservabilityContext {
  return {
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
  };
}

/**
 * Pre-formatted context for error tracking integrations.
 *
 * Returns `dist`, `tags`, and `context` shaped for direct use with
 * Sentry, Bugsnag, Datadog, or any provider. Handles the embedded
 * fallback automatically: when no OTA bundle is active, `source`
 * is `'embedded'` and `dist` is `'embedded'`.
 *
 * If the installed bundle has `pendingApply: true` it is not yet
 * executing, so the context falls back to `'embedded'`.
 */
export async function getObservabilityContext(): Promise<ObservabilityContext> {
  const runtime = getEnabledRuntime();
  if (!runtime) {
    return getEmbeddedObservabilityContext();
  }

  await waitForLocalStartupIfNeeded();
  const info = activeBundleInfoForObservability;

  if (!info || info.pendingApply || !info.hash) {
    return getEmbeddedObservabilityContext();
  }

  return {
    source: 'ota',
    dist: info.hash,
    tags: {
      bundle_drop_hash: info.hash,
      bundle_drop_channel: info.channelName ?? null,
      bundle_drop_version: info.bundleVersion != null ? `${info.bundleVersion}` : null,
      bundle_drop_runtime_version: info.runtimeVersion ?? null,
      bundle_drop_platform: info.platform ?? null,
    },
    context: info,
  };
}

/**
 * Read the current local update state from disk.
 */
export async function getRuntimeUpdateState() {
  if (!getEnabledRuntime()) {
    return {
      hasBundle: false,
      info: null,
      pendingApply: false,
    };
  }
  return refreshState();
}

/**
 * Named-export variant of `useBundleDrop().checkLatest()`.
 */
export async function checkForUpdate(onStatusUpdate?: StatusHandler): Promise<UpdateCheckResponse | null> {
  const { response } = await checkLatest(onStatusUpdate);
  return response;
}

/**
 * Named-export variant of `useBundleDrop().downloadUpdate()`.
 */
export async function downloadUpdate(
  onStatusUpdate?: StatusHandler,
): Promise<DownloadUpdateResult> {
  const { result } = await downloadAndStage(onStatusUpdate);
  return result;
}

/**
 * Named-export variant of `useBundleDrop().applyUpdate()`.
 */
export async function applyUpdate(onStatusUpdate?: StatusHandler): Promise<ApplyUpdateResult> {
  const { result } = await applyDownloadedUpdate(onStatusUpdate);
  return result;
}

/**
 * Named-export variant of `useBundleDrop().fetchAvailableChannels()`.
 */
export async function getAvailableChannels(): Promise<string[]> {
  return fetchAvailableChannels();
}

/**
 * Named-export variant of `useBundleDrop().fetchBundles()`.
 */
export async function getAvailableBundles(
  options?: GetAvailableBundlesOptions,
): Promise<AvailableBundlesPage> {
  return fetchAvailableBundles(options);
}

/**
 * Download and stage a specific bundle by hash and URL instead of browsing through `fetchBundles()`.
 */
export async function installBundle(
  hash: string,
  downloadUrl: string,
  bundleVersion?: number,
  version?: string,
  runtimeVersion?: string,
  onStatusUpdate?: StatusHandler,
): Promise<DownloadUpdateResult> {
  const runtime = getEnabledRuntime(onStatusUpdate);
  if (!runtime) {
    return { status: 'disabled' };
  }
  await waitForStartupIfNeeded();

  if (isRuntimeDeliveryConfigured(projectConfig.runtimeDelivery)) {
    emitStatus(MANAGED_DIRECT_INSTALL_NOT_AUTHORIZED_STATUS, onStatusUpdate);
    return { status: 'incompatible' };
  }

  return withBusy(async () => {
    const { channelName } = assertBundleDropInitialized();
    const statusHandler = (status: string) => emitStatus(status, onStatusUpdate);
    const downloadResult = await withOtaProgress(statusHandler, () => installBundleInternal(
      hash,
      downloadUrl,
      bundleVersion,
      version,
      runtimeVersion,
      { channelName, onStatusUpdate: statusHandler, onDownloadStart: startDownloading },
    ));
    const result = await handleDownloadRollback(downloadResult);

    const status = getDownloadStatus(result);
    if (status) {
      emitStatus(status, onStatusUpdate);
    }

    return result;
  });
}
