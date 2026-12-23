import {
  acknowledgeInstalledReport,
  mergeInstalledReportHistory,
  readInstalledReportChannel,
} from '../../fs/installedReportHistory';
import { mockReadFile, readMockJson, setMockFile } from '../mocks/native/fs';
import { setMockConfig } from '../mocks/context';

jest.mock('../../context', () => require('../mocks/context'));
jest.mock('../../native/fs', () => require('../mocks/native/fs'));

const PATH = '/mock/doc/bundle-drop/installed-report-history.json';

describe('installed report history', () => {
  it('preserves valid history when reading fails, then permits a later retry', async () => {
    const { scope } = await mergeInstalledReportHistory('install', {});
    await acknowledgeInstalledReport(scope, 'old');
    mockReadFile.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(acknowledgeInstalledReport(scope, 'new')).rejects.toThrow('storage unavailable');
    expect(readMockJson(PATH)).toEqual(expect.objectContaining({ hashes: ['old'] }));
    await acknowledgeInstalledReport(scope, 'new');
    expect(readMockJson(PATH)).toMatchObject({ hashes: ['old', 'new'] });
  });

  it('bounds legacy history to fifty unique hashes and refreshes a newly acknowledged hash', async () => {
    const legacy = Array.from({ length: 55 }, (_, index) => `hash-${index}`);
    const { scope, hashes } = await mergeInstalledReportHistory('install', {
      legacyHashes: [...legacy, 'hash-54'],
    });
    expect(hashes).toEqual(legacy.slice(5));
    await acknowledgeInstalledReport(scope, 'hash-5');
    expect(readMockJson(PATH)).toMatchObject({ hashes: [...legacy.slice(6), 'hash-5'] });
    await acknowledgeInstalledReport(scope, 'new');
    expect(readMockJson(PATH)).toMatchObject({ hashes: [...legacy.slice(7), 'hash-5', 'new'] });
  });

  it.each([
    ['installation', () => {}, 'new-install'],
    ['project', () => setMockConfig({ project: { name: 'Other', slug: 'other' } }), 'install'],
    ['organization', () => setMockConfig({ org: { slug: 'other' } }), 'install'],
    ['server', () => setMockConfig({ serverUrl: 'https://other.example.com' }), 'install'],
  ] as const)('does not inherit old or unscoped legacy history after a %s change', async (_name, change, installId) => {
    const previous = await mergeInstalledReportHistory('install', {
      legacyHashes: ['old'],
      installedBundle: { hash: 'old', channelName: 'Previous channel' },
    });
    change();
    await expect(readInstalledReportChannel(installId, 'old')).resolves.toBeUndefined();
    const next = await mergeInstalledReportHistory(installId, { legacyHashes: ['old'] });
    expect(next.hashes).toEqual([]);
    await acknowledgeInstalledReport(previous.scope, 'late old request');
    await acknowledgeInstalledReport(next.scope, 'new');
    expect(readMockJson(PATH)).toEqual({ scope: next.scope, hashes: ['new'] });
  });

  it.each([
    'null', '{}', '{"scope":1,"hashes":[]}',
    '{"scope":"scope","hashes":null}', '{"scope":"scope","hashes":[1]}', 'not-json',
  ])('recovers malformed history without importing unscoped legacy acknowledgements: %s', async raw => {
    setMockFile(PATH, raw);
    const { scope, hashes } = await mergeInstalledReportHistory('install', { legacyHashes: ['unscoped'] });
    expect(hashes).toEqual([]);
    await acknowledgeInstalledReport(scope, 'new');
    expect(readMockJson(PATH)).toMatchObject({ hashes: ['new'] });
  });

  it('bounds recent attributions and retains the first channel for a known hash', async () => {
    for (let index = 0; index <= 50; index++) {
      await mergeInstalledReportHistory('install', {
        installedBundle: { hash: `hash-${index}`, channelName: 'Original' },
      });
    }
    expect((readMockJson(PATH) as { channels: unknown[] }).channels).toHaveLength(50);
    await expect(readInstalledReportChannel('install', 'hash-0')).resolves.toBeUndefined();
    await mergeInstalledReportHistory('install', {
      installedBundle: { hash: 'hash-1', channelName: 'Later session' },
    });
    await expect(readInstalledReportChannel('install', 'hash-1')).resolves.toBe('Original');
  });

  it('reads old acknowledgements and discards malformed optional channel records independently', async () => {
    const { scope } = await mergeInstalledReportHistory('install', {});
    setMockFile(PATH, JSON.stringify({ scope, hashes: ['legacy'] }));
    await expect(readInstalledReportChannel('install', 'legacy')).resolves.toBeUndefined();
    expect(readMockJson(PATH)).toEqual({ scope, hashes: ['legacy'] });

    setMockFile(PATH, JSON.stringify({ scope, hashes: ['legacy'], channels: [
      null, { hash: 1, channelName: 'Other' }, { hash: 'legacy', channelName: ' ' },
      { hash: 'other', channelName: 'Verified' }, { hash: 'other', channelName: 'Duplicate' },
    ] }));
    const history = await mergeInstalledReportHistory('install', {});
    expect(history).toEqual({ scope, hashes: ['legacy'], channels: [{ hash: 'other', channelName: 'Verified' }] });
    await expect(readInstalledReportChannel('install', 'legacy')).resolves.toBeUndefined();
    await expect(readInstalledReportChannel('install', 'other')).resolves.toBe('Verified');
  });

  it('lets a recovery lookup finish before a later write replaces the history', async () => {
    const initial = await mergeInstalledReportHistory('original-install', {
      installedBundle: { hash: 'original', channelName: 'Original' },
    });
    let startedReading = () => {};
    const readStarted = new Promise<void>(resolve => { startedReading = resolve; });
    let finishReading = () => {};
    const readFinished = new Promise<void>(resolve => { finishReading = resolve; });
    mockReadFile.mockImplementationOnce(async () => {
      startedReading();
      await readFinished;
      return JSON.stringify(readMockJson(PATH));
    });

    const lookup = readInstalledReportChannel('original-install', 'original');
    await readStarted;
    const write = mergeInstalledReportHistory('new-install', {
      installedBundle: { hash: 'new', channelName: 'New' },
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(readMockJson(PATH)).toEqual(initial);

    finishReading();
    await expect(lookup).resolves.toBe('Original');
    await write;
    await expect(readInstalledReportChannel('new-install', 'original')).resolves.toBeUndefined();
    await expect(readInstalledReportChannel('new-install', 'new')).resolves.toBe('New');
  });
});
