import type { AxiosResponse } from 'axios';

import type {
  BundleListResponse,
  PublicChannelsParams,
  ReportInstalledPayload,
  ReportLocalRollbackPayload,
  BundleListParams,
} from '../../../api/types';

export const mockGetPublicChannels = jest.fn<
  Promise<AxiosResponse<string[]>>,
  [PublicChannelsParams]
>();

export const mockReportInstalled = jest.fn<
  Promise<AxiosResponse<void>>,
  [string, string, ReportInstalledPayload]
>();

export const mockReportLocalRollback = jest.fn<
  Promise<AxiosResponse<void>>,
  [string, string, ReportLocalRollbackPayload]
>();

export const mockGetBundleList = jest.fn<
  Promise<AxiosResponse<BundleListResponse>>,
  [string, BundleListParams]
>();

export const resetClientApiMocks = () => {
  mockGetPublicChannels.mockReset();
  mockReportInstalled.mockReset();
  mockReportLocalRollback.mockReset();
  mockGetBundleList.mockReset();
};

export const getPublicChannels = (...args: [PublicChannelsParams]) => mockGetPublicChannels(...args);

export const reportInstalled = (...args: [string, string, ReportInstalledPayload]) =>
  mockReportInstalled(...args);

export const reportLocalRollback = (...args: [string, string, ReportLocalRollbackPayload]) =>
  mockReportLocalRollback(...args);

export const getBundleList = (...args: [string, BundleListParams]) => mockGetBundleList(...args);
