import type { UpdateCheckResponse } from '../api/types';
import { runtimeVersion as binaryRuntimeVersion } from '../context';
import { BundleDropError } from '../errors';
import { nativeOtaRequest, stageOtaUpdateNative } from '../native/ota';
import { assertBundleDropInitialized } from '../runtime/initState';

export type DownloadUpdateResult =
  | { status: 'staged'; bundlePath: string; hash: string }
  | { status: 'upToDate'; reason?: string; skippedFailedBundle?: boolean; skippedHash?: string }
  | { status: 'disabled' }
  | { status: 'incompatible' }
  | { status: 'rollback'; reason?: string; pendingApply?: boolean };

type DownloadOptions = {
  channelName: string;
  decision?: UpdateCheckResponse;
  automatic?: boolean;
  onDownloadStart: () => void;
};

export async function downloadUpdate(
  { channelName, decision, automatic, onDownloadStart }: DownloadOptions,
  onStatusUpdate: (status: string) => void,
): Promise<DownloadUpdateResult> {
  if (decision) onDownloadStart();
  try {
    return await stageOtaUpdateNative({
      ...nativeOtaRequest(channelName, automatic),
      policy: assertBundleDropInitialized().policy,
      decision,
    });
  } catch (cause) {
    const nativeCode = (cause as { code?: string } | null)?.code;
    const code = nativeCode === 'DOWNLOAD_FAILED' || nativeCode === 'RESOLVE_FAILED'
      ? nativeCode
      : 'INSTALL_FAILED';
    const step = code === 'DOWNLOAD_FAILED' ? 'download' : code === 'RESOLVE_FAILED' ? 'resolve' : 'install';
    const error = new BundleDropError({
      message: 'Native OTA update failed',
      code,
      step,
      context: { channelName },
      cause,
    });
    onStatusUpdate(`❌ OTA update failed (${error.code}/${error.step})`);
    throw error;
  }
}

export type InstallBundleOptions = {
  channelName: string;
  onStatusUpdate: (status: string) => void;
  onDownloadStart: () => void;
};

export async function installBundle(
  hash: string,
  downloadUrl: string,
  bundleVersion: number | undefined,
  version: string | undefined,
  runtimeVersion: string | undefined,
  options: InstallBundleOptions,
): Promise<DownloadUpdateResult> {
  const { channelName } = options;
  return downloadUpdate({
    channelName,
    onDownloadStart: options.onDownloadStart,
    decision: {
      action: 'INSTALL',
      mode: 'full',
      hash,
      bundleHash: hash,
      channelName,
      downloadUrl,
      bundleVersion,
      version,
      runtimeVersion: runtimeVersion ?? binaryRuntimeVersion,
    },
  }, options.onStatusUpdate);
}
