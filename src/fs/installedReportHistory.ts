import RNFS from '../native/fs';
import { BUNDLE_DROP_ROOT, config } from '../context';
import { normalizeProjectChannel } from '../projectStartupOptions';
import { ensureDir } from './fsUtils';

export const MAX_REPORTED_INSTALL_HASHES = 50;

type InstallChannel = { hash: string; channelName: string };
type InstalledReportHistory = {
  scope: string;
  hashes: string[];
  channels?: InstallChannel[];
};
type InstalledReportUpdate = {
  legacyHashes?: string[];
  installedBundle?: { hash: string; channelName?: string };
};

const historyPath = `${BUNDLE_DROP_ROOT}/installed-report-history.json`;

// Serialize read/merge/write so simultaneous reports for different hashes cannot
// overwrite one another. This file outlives disposable current-bundle metadata.
let pendingHistoryOperation: Promise<unknown> = Promise.resolve();

function serializeHistory<T>(work: () => Promise<T>): Promise<T> {
  const operation = pendingHistoryOperation.then(work);
  pendingHistoryOperation = operation.catch(() => {});
  return operation;
}

function installScope(installId: string): string {
  return JSON.stringify([config.serverUrl, config.org.slug, config.project.slug, installId]);
}

async function readHistory(): Promise<InstalledReportHistory | null | undefined> {
  if (!(await RNFS.exists(historyPath))) return undefined;
  const contents = await RNFS.readFile(historyPath, 'utf8');
  try {
    const history: InstalledReportHistory | null = JSON.parse(contents);
    return typeof history?.scope === 'string' && Array.isArray(history.hashes) &&
      history.hashes.every(hash => typeof hash === 'string') ? history : null;
  } catch {
    return null;
  }
}

function readChannels(history: InstalledReportHistory | null | undefined): Map<string, string> {
  const channels = new Map<string, string>();
  if (Array.isArray(history?.channels)) {
    for (const record of history.channels) {
      const channelName = normalizeProjectChannel(record?.channelName);
      const hash = record?.hash;
      if (typeof hash === 'string' && hash && channelName && !channels.has(hash)) {
        channels.set(hash, channelName);
      }
    }
  }
  return channels;
}

export function readInstalledReportChannel(installId: string, hash: string): Promise<string | undefined> {
  const scope = installScope(installId);
  return serializeHistory(async () => {
    const history = await readHistory();
    return history?.scope === scope ? readChannels(history).get(hash) : undefined;
  });
}

export function mergeInstalledReportHistory(
  installId: string,
  update: InstalledReportUpdate,
): Promise<InstalledReportHistory> {
  return updateHistory(installScope(installId), update);
}

export async function acknowledgeInstalledReport(scope: string, reportedHash: string): Promise<void> {
  await updateHistory(scope, { reportedHash });
}

function updateHistory(
  scope: string,
  { legacyHashes = [], installedBundle, reportedHash }: InstalledReportUpdate & { reportedHash?: string },
): Promise<InstalledReportHistory> {
  return serializeHistory(async () => {
    const existing = await readHistory();
    const sameScope = existing?.scope === scope;
    // A late HTTP acknowledgement cannot replace another install's ledger.
    if (reportedHash && !sameScope) return { scope, hashes: [] };

    // Legacy metadata has no scope. Migrate it only when creating the ledger.
    const hashes = new Set(sameScope ? existing.hashes : existing === undefined ? legacyHashes : []);
    if (reportedHash) {
      hashes.delete(reportedHash);
      hashes.add(reportedHash);
    }

    const channels = readChannels(sameScope ? existing : undefined);
    if (installedBundle) {
      const { hash } = installedBundle;
      const channelName = channels.get(hash) ?? normalizeProjectChannel(installedBundle.channelName);
      if (channelName) {
        channels.delete(hash);
        channels.set(hash, channelName);
      }
    }
    const recentChannels = [...channels].slice(-MAX_REPORTED_INSTALL_HASHES)
      .map(([hash, channelName]) => ({ hash, channelName }));
    const history: InstalledReportHistory = {
      scope,
      hashes: [...hashes].slice(-MAX_REPORTED_INSTALL_HASHES),
      ...(recentChannels.length ? { channels: recentChannels } : {}),
    };
    if (JSON.stringify(existing) !== JSON.stringify(history)) {
      await ensureDir(BUNDLE_DROP_ROOT);
      await RNFS.writeFile(historyPath, JSON.stringify(history), 'utf8');
    }
    return history;
  });
}
