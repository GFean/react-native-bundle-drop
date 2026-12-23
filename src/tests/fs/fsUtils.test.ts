import { atomicWriteJson } from '../../fs/fsUtils';
import { getMockFile } from '../mocks/native/fs';

jest.mock('../../native/fs', () => require('../mocks/native/fs'));

describe('fs/fsUtils', () => {
  it('falls back to direct writes when atomic moves fail', async () => {
    const nativeFs = require('../mocks/native/fs') as typeof import('../mocks/native/fs');

    nativeFs.mockMoveFile.mockRejectedValueOnce(new Error('rename failed'));
    await atomicWriteJson('/mock/doc/state.json', { ready: true });

    expect(JSON.parse(getMockFile('/mock/doc/state.json') || '{}')).toEqual({ ready: true });
  });
});
