import { config, platform, runtimeVersion } from '../context';
import { BundleInfo, readBundleInfo } from '../bundleInfo';
import { reportInstalled, reportLocalRollback as postLocalRollbackReport } from '../api/clientApi';
import { getDownloadedBundlePathNative } from '../native/bundleDropNative';
import { getOrCreateInstallId } from '../fs/installId';
import { getCurrentUserProperties } from '../fs/userProperties';
import { getBundleDropRuntimeConfig } from '../runtime/initState';
import {
  acknowledgeInstalledReport,
  mergeInstalledReportHistory,
  readInstalledReportChannel,
} from '../fs/installedReportHistory';

export type FailedBundleRecord = {
  reason: 'crash_loop';
  failedAt: number;
  crashCount?: number;
  channelName?: string;
  runtimeVersion?: string;
  previousHash?: string;
};

const installedReportInFlightHashes = new Set<string>();

function legacyReportedHashes(info: BundleInfo): string[] {
  return [
    ...(info.installedReportedHashes ?? []),
    ...(info.lastInstalledReportedHash ? [info.lastInstalledReportedHash] : []),
  ];
}

export async function preserveInstalledReportHistory(info: BundleInfo): Promise<void> {
  try {
    const installId = await getOrCreateInstallId();
    await mergeInstalledReportHistory(installId, { legacyHashes: legacyReportedHashes(info) });
  } catch (e) {
    // Reporting persistence must not prevent authoritative embedded recovery.
    console.warn('⚠️ Failed to preserve install-report history:', e);
  }
}

export async function getInstalledReportChannel(hash: string): Promise<string | undefined> {
  try {
    return await readInstalledReportChannel(await getOrCreateInstallId(), hash);
  } catch (e) {
    console.warn('⚠️ Failed to read install-report channel:', e);
    return undefined;
  }
}

async function getReportingState() {
  const info = await readBundleInfo();
  const path = await getDownloadedBundlePathNative();
  return {
    hasBundle: !!path,
    info,
  };
}

export async function reportInstalledIfReady(state?: { hasBundle?: boolean; info?: BundleInfo | null }) {
  const current = state ?? (await getReportingState());
  const info = state?.info ?? current.info;
  const hasBundle = state?.hasBundle ?? current.hasBundle;

  if (typeof info?.hash !== 'string' || !info.hash) return;
  if (info.pendingApply) return;
  if (hasBundle === false) return;
  if (installedReportInFlightHashes.has(info.hash)) return;

  const reportedHash = info.hash;
  installedReportInFlightHashes.add(reportedHash);
  try {
    const installId = await getOrCreateInstallId();
    const history = await mergeInstalledReportHistory(installId, {
      legacyHashes: legacyReportedHashes(info),
      installedBundle: { hash: reportedHash, channelName: info.channelName },
    });
    const channelName = history.channels?.find(entry => entry.hash === reportedHash)?.channelName;
    if (!channelName || history.hashes.includes(reportedHash)) return;
    const userProperties = await getCurrentUserProperties();
    const appEnvironment = getBundleDropRuntimeConfig()?.environment ?? null;
    await reportInstalled(config.project.slug, reportedHash, {
      channelName,
      platform: info.platform,
      installId,
      runtimeVersion: info.runtimeVersion ?? runtimeVersion ?? null,
      environment: appEnvironment,
      userProperties: Object.keys(userProperties).length > 0 ? userProperties : undefined,
    });
    await acknowledgeInstalledReport(history.scope, reportedHash);
  } catch (e) {
    console.warn('⚠️ Failed to report bundle install:', e?.toString?.() || e);
  } finally {
    installedReportInFlightHashes.delete(reportedHash);
  }
}

export async function reportLocalRollback(
  hash: string,
  record: FailedBundleRecord,
): Promise<void> {
  const [installId, userProperties] = await Promise.all([
    getOrCreateInstallId(),
    getCurrentUserProperties(),
  ]);
  const appEnvironment = getBundleDropRuntimeConfig()?.environment ?? null;

  await postLocalRollbackReport(config.project.slug, hash, {
    reason: record.reason,
    previousHash: record.previousHash ?? null,
    channelName: record.channelName ?? null,
    platform,
    installId,
    runtimeVersion: record.runtimeVersion ?? runtimeVersion ?? null,
    environment: appEnvironment,
    userProperties: Object.keys(userProperties).length > 0 ? userProperties : undefined,
    crashCount: record.crashCount ?? null,
    failedAt: record.failedAt ? new Date(record.failedAt * 1000).toISOString() : null,
  });
}
