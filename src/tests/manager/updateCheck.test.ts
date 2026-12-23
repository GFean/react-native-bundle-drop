import { checkForUpdate, getAvailableBundles, getAvailableChannels } from '../../manager/updateCheck';
import { nativeOtaRequest, resolveOtaUpdateNative } from '../../native/ota';
import { mockGetBundleList, mockGetPublicChannels } from '../mocks/api/clientApi';
import { setMockConfig } from '../mocks/context';

jest.mock('../../context', () => require('../mocks/context'));
jest.mock('../../api/clientApi', () => require('../mocks/api/clientApi'));
jest.mock('../../native/ota', () => ({
  nativeOtaRequest: jest.fn(),
  resolveOtaUpdateNative: jest.fn().mockResolvedValue(null),
}));

const page = { items: [], nextCursor: null, hasMore: false };
const response = <T>(data: T) => ({ data, status: 200, statusText: 'OK', headers: {}, config: {} as never });

it('marks only startup-driven bridge checks as automatic', async () => {
  await checkForUpdate('Beta');
  await checkForUpdate('Beta', undefined, true);
  expect(nativeOtaRequest).toHaveBeenNthCalledWith(1, 'Beta', false);
  expect(nativeOtaRequest).toHaveBeenNthCalledWith(2, 'Beta', true);
  expect(resolveOtaUpdateNative).toHaveBeenCalledTimes(2);
});

describe('OTA bundle catalog', () => {
  it('fetches public channels for the configured project', async () => {
    mockGetPublicChannels.mockResolvedValue(response(['General', 'Beta']));
    await expect(getAvailableChannels()).resolves.toEqual(['General', 'Beta']);
    expect(mockGetPublicChannels).toHaveBeenCalledWith({ projectSlug: 'bundle-drop-app' });
  });

  it('propagates invalid and failed channel responses', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockGetPublicChannels.mockResolvedValueOnce(response(null as never));
      await expect(getAvailableChannels()).rejects.toThrow('Invalid channel list response');
      mockGetPublicChannels.mockRejectedValueOnce(new Error('offline'));
      await expect(getAvailableChannels()).rejects.toThrow('offline');
      mockGetPublicChannels.mockRejectedValueOnce(null);
      await expect(getAvailableChannels()).rejects.toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('uses default and explicit bundle filters', async () => {
    mockGetBundleList.mockResolvedValue(response(page));
    await expect(getAvailableBundles()).resolves.toEqual(page);
    expect(mockGetBundleList).toHaveBeenCalledWith('bundle-drop-app', {
      channelName: 'General', platform: 'android',
    });
    await expect(getAvailableBundles({ channelName: 'Beta', platform: 'ios', limit: 2, cursor: 'next' }))
      .resolves.toEqual(page);
    expect(mockGetBundleList).toHaveBeenCalledWith('bundle-drop-app', {
      channelName: 'Beta', platform: 'ios', limit: 2, cursor: 'next',
    });
  });

  it('rejects catalog requests without a project slug', async () => {
    setMockConfig({ project: { name: 'Unnamed', slug: '' } });
    await expect(getAvailableChannels()).rejects.toThrow('Missing project slug');
    await expect(getAvailableBundles()).rejects.toThrow('Missing project slug');
  });
});
