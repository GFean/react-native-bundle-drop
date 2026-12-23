import type { AxiosResponse } from 'axios';

jest.mock('../../context', () => require('../mocks/context'));

type ClientApiModule = typeof import('../../api/clientApi');
type ClientModule = typeof import('../../api/client');

const apiResponse = <T>(data: T): AxiosResponse<T> => ({
  data,
  status: 200,
  statusText: 'OK',
  headers: {},
  config: {} as never,
});

const loadClientApiModule = () => {
  jest.resetModules();
  const client = require('../../api/client') as ClientModule;
  const clientApi = require('../../api/clientApi') as ClientApiModule;
  return { clientApi, apiClient: client.apiClient };
};

describe('api/clientApi', () => {
  it('calls the public channel and installed-report endpoints with encoded params', async () => {
    const { clientApi, apiClient } = loadClientApiModule();
    const get = jest.spyOn(apiClient, 'get').mockResolvedValue(apiResponse(['General']));
    const post = jest.spyOn(apiClient, 'post').mockResolvedValue(apiResponse(undefined));

    await clientApi.getPublicChannels({ projectSlug: 'team/app' });
    await clientApi.reportInstalled('team/app', 'hash/1', {
      channelName: 'General',
      platform: 'ios',
      installId: 'install-2',
      runtimeVersion: '2.0.0',
      userProperties: { age: 33, beta: true, plan: 'pro' },
    });
    await clientApi.reportLocalRollback('team/app', 'hash/1', {
      reason: 'crash_loop',
      channelName: 'General',
      platform: 'ios',
      installId: 'install-2',
      runtimeVersion: '2.0.0',
      previousHash: 'hash-0',
    });

    expect(get).toHaveBeenCalledWith('/projects/team%2Fapp/channels/public', {
      headers: {
        Accept: 'application/json',
      },
      timeout: 15000,
    });
    expect(post).toHaveBeenCalledWith(
      '/projects/team%2Fapp/bundle/hash%2F1/installed',
      {
        channelName: 'General',
        platform: 'ios',
        installId: 'install-2',
        runtimeVersion: '2.0.0',
        userProperties: { age: 33, beta: true, plan: 'pro' },
      },
      {
        headers: {
          Accept: 'application/json',
        },
        timeout: 3000,
      }
    );
    expect(post).toHaveBeenCalledWith(
      '/projects/team%2Fapp/bundle/hash%2F1/local-rollback-report',
      {
        reason: 'crash_loop',
        channelName: 'General',
        platform: 'ios',
        installId: 'install-2',
        runtimeVersion: '2.0.0',
        previousHash: 'hash-0',
      },
      {
        headers: {
          Accept: 'application/json',
        },
        timeout: 10000,
      }
    );
  });

  it('builds the bundle list query string from the provided filters', async () => {
    const { clientApi, apiClient } = loadClientApiModule();
    const get = jest.spyOn(apiClient, 'get').mockResolvedValue(apiResponse({
      items: [],
      nextCursor: null,
      hasMore: false,
    }));

    await clientApi.getBundleList('demo project', {
      channelName: 'Beta Users',
      platform: 'android',
      limit: 50,
      cursor: 'next/123',
    });

    expect(get).toHaveBeenCalledWith(
      '/projects/demo%20project/bundle/list?channelName=Beta%20Users&platform=android&limit=50&cursor=next%2F123',
      {
        headers: { Accept: 'application/json' },
        timeout: 15000,
      }
    );
  });
});
