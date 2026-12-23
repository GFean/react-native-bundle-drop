import { getBundleList, getPublicChannels } from '../api/clientApi';
import type { BundleListItem, UpdateCheckResponse } from '../api/types';
import { config, defaultChannel, platform } from '../context';
import { nativeOtaRequest, resolveOtaUpdateNative } from '../native/ota';

export async function checkForUpdate(
  channelName: string,
  onStatusUpdate?: (status: string) => void,
  automatic = false,
): Promise<UpdateCheckResponse | null> {
  onStatusUpdate?.('🔍 Checking for updates...');
  try {
    return await resolveOtaUpdateNative(nativeOtaRequest(channelName, automatic));
  } catch {
    console.warn('⚠️ BundleDrop native update check failed.');
    return null;
  }
}

export async function getAvailableChannels(): Promise<string[]> {
  const { project } = config;
  if (!project?.slug) {
    throw new Error('Missing project slug in bundle.drop.config.js');
  }

  try {
    const res = await getPublicChannels({
      projectSlug: project.slug,
    });
    if (!Array.isArray(res.data)) {
      throw new Error('Invalid channel list response');
    }
    return res.data;
  } catch (e) {
    console.warn('⚠️ Failed to fetch available channels:', e?.toString?.() || e);
    throw e;
  }
}

/**
 * Query options for browsing downloadable bundles from a public channel.
 */
export type GetAvailableBundlesOptions = {
  /** Channel to browse. Defaults to the active runtime channel. */
  channelName?: string;
  /** Override platform when browsing bundles outside the current device platform. */
  platform?: string;
  /** Maximum number of items to return in this page. */
  limit?: number;
  /** Cursor returned by a previous page response. */
  cursor?: string;
};

/**
 * One page of public bundle-list results.
 */
export type AvailableBundlesPage = {
  /** Bundles available on the requested channel/page. */
  items: BundleListItem[];
  /** Cursor for the next page, or `null` when there is no next page. */
  nextCursor: string | null;
  /** `true` when another page can be fetched with `nextCursor`. */
  hasMore: boolean;
};

export async function getAvailableBundles(
  options?: GetAvailableBundlesOptions,
): Promise<AvailableBundlesPage> {
  const { project } = config;
  if (!project?.slug) {
    throw new Error('Missing project slug in bundle.drop.config.js');
  }

  const channelName = options?.channelName || defaultChannel;
  const res = await getBundleList(project.slug, {
    channelName,
    platform: options?.platform || platform,
    limit: options?.limit,
    cursor: options?.cursor,
  });

  return res.data;
}
