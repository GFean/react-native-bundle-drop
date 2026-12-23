import { NativeEventEmitter, NativeModules } from 'react-native';
import type { UpdateCheckResponse } from '../api/types';
import type { BundleInfo } from '../bundleInfo';
import { bundleDropConfig, config as projectConfig } from '../context';
import { isRuntimeDeliveryConfigured, type RuntimeDeliveryConfig } from '../loadConfig';
import type { DownloadUpdateResult } from '../manager/downloadAndInstall';
import { assertBundleDropInitialized } from '../runtime/initState';
import {
  RUNTIME_DELIVERY_DIAGNOSTIC_NAMES,
  recordRuntimeDeliveryDiagnostic,
  type RuntimeDeliveryDiagnosticDetails,
  type RuntimeDeliveryDiagnosticName,
} from '../runtime-delivery/diagnostics';
import type { UpdatePhase, UpdatePolicy } from '../types';

type OtaRequest = {
  config: {
    serverUrl: string;
    project: { slug: string; apiKey?: string };
    runtimeDelivery?: RuntimeDeliveryConfig;
    rollback: { maxCrashCount: number; healthCheckMode: 'auto' | 'manual'; healthyAfterSec: number };
  };
  channelName: string;
  environment: string;
  automatic?: true;
  checkOnly?: true;
};

type OtaStageRequest = OtaRequest & {
  policy: UpdatePolicy;
  allowColdLaunch: boolean;
  scopeRevision?: number;
  decision?: UpdateCheckResponse;
};

type Diagnostic = { name: RuntimeDeliveryDiagnosticName; details?: RuntimeDeliveryDiagnosticDetails };

export type OtaSession = {
  startupCheckOwned: boolean;
  startupChannel?: string;
  startupLocalVerificationDeferred?: boolean;
  startupPending?: boolean;
  startupPhase?: 'checking' | 'downloading';
  diagnostics?: Diagnostic[];
};

export type OtaProgress = {
  phase: UpdatePhase;
  status?: string;
  channelName?: string;
  source?: 'startup' | 'bridge';
  diagnostics?: Diagnostic[];
};

type NativeOtaModule = {
  nativeOtaProtocolVersion: 1;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
  configureOtaSession(request: string): Promise<string>;
  setStartupChannelOverride(channelName: string | null): Promise<boolean | null | void>;
  setOtaSessionChannel(channelName: string): Promise<void>;
  resolveOtaUpdate(request: string): Promise<string>;
  stageOtaUpdate(request: string): Promise<string>;
  getStagedOtaUpdate(): Promise<string | null>;
  getOtaInstallId(): Promise<string>;
  activateStagedOtaUpdate(hash: string): Promise<boolean>;
};

const nativeModule = NativeModules.BundleDrop as NativeOtaModule | undefined;
const ota = nativeModule?.nativeOtaProtocolVersion === 1 ? nativeModule : undefined;
const revisions = new WeakMap<UpdateCheckResponse, number>();

export const NATIVE_OTA_CAPABILITY_WARNING =
  '[BundleDrop] This SDK requires a matching native build for OTA updates. ' +
  'Rebuild and reinstall the app to enable BundleDrop.';
export const hasNativeOtaPipeline = ota !== undefined;

export function nativeOtaRequest(channelName: string, automatic = false): OtaRequest {
  const { serverUrl, project, runtimeDelivery } = projectConfig;
  const { environment, checkOnly } = assertBundleDropInitialized();
  return {
    config: {
      serverUrl,
      project: { slug: project.slug, apiKey: project.apiKey },
      ...(isRuntimeDeliveryConfigured(runtimeDelivery) ? { runtimeDelivery } : {}),
      rollback: bundleDropConfig.rollback,
    },
    channelName,
    environment,
    ...(automatic ? { automatic: true } : {}),
    ...(automatic && checkOnly ? { checkOnly: true } : {}),
  };
}

function requireNativeOta(): NativeOtaModule {
  if (!ota) {
    throw new Error(NATIVE_OTA_CAPABILITY_WARNING);
  }
  return ota;
}

function recordDiagnostics(diagnostics: Diagnostic[] | undefined): void {
  for (const diagnostic of diagnostics ?? []) {
    if (RUNTIME_DELIVERY_DIAGNOSTIC_NAMES.includes(diagnostic.name)) {
      recordRuntimeDeliveryDiagnostic(diagnostic.name, diagnostic.details);
    }
  }
}

export async function configureOtaSessionNative(options: {
  channelName: string;
  explicitChannel: boolean;
  enabled: boolean;
}): Promise<OtaSession> {
  const raw = await requireNativeOta().configureOtaSession(JSON.stringify(options));
  const result: OtaSession = JSON.parse(raw);
  recordDiagnostics(result.diagnostics);
  return result;
}

export async function setStartupChannelOverrideNative(channelName: string | null): Promise<boolean> {
  // Older native builds gave no acknowledgement. Keep their existing bookkeeping.
  return await requireNativeOta().setStartupChannelOverride(channelName) !== false;
}

export async function setOtaSessionChannelNative(channelName: string): Promise<void> {
  await requireNativeOta().setOtaSessionChannel(channelName);
}

export async function resolveOtaUpdateNative(request: OtaRequest): Promise<UpdateCheckResponse | null> {
  const raw = await requireNativeOta().resolveOtaUpdate(JSON.stringify(request));
  const { decision, scopeRevision, diagnostics }: {
    decision: UpdateCheckResponse | null;
    scopeRevision: number;
    diagnostics: Diagnostic[];
  } = JSON.parse(raw);
  recordDiagnostics(diagnostics);
  if (decision) revisions.set(decision, scopeRevision);
  return decision;
}

export async function stageOtaUpdateNative(
  request: OtaRequest & { policy: UpdatePolicy; decision?: UpdateCheckResponse },
): Promise<DownloadUpdateResult> {
  const input: OtaStageRequest = {
    ...request,
    allowColdLaunch: request.policy !== 'manual',
    scopeRevision: request.decision && revisions.get(request.decision),
  };
  const raw = await requireNativeOta().stageOtaUpdate(JSON.stringify(input));
  const { result, diagnostics }: { result: DownloadUpdateResult; diagnostics: Diagnostic[] } =
    JSON.parse(raw);
  recordDiagnostics(diagnostics);
  return result;
}

export async function readStagedOtaUpdateNative(): Promise<{ bundlePath: string; info: BundleInfo } | null> {
  const raw = await ota?.getStagedOtaUpdate();
  return raw ? JSON.parse(raw) : null;
}

export function activateStagedOtaUpdateNative(hash: string): Promise<boolean> {
  return requireNativeOta().activateStagedOtaUpdate(hash);
}

export function getOtaInstallIdNative(): Promise<string> {
  return requireNativeOta().getOtaInstallId();
}

export function subscribeOtaProgressNative(listener: (progress: OtaProgress) => void) {
  return new NativeEventEmitter(requireNativeOta()).addListener('BundleDropOtaProgress', (progress: OtaProgress) => {
    recordDiagnostics(progress.diagnostics);
    listener(progress);
  });
}
