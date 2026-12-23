type NativeFsModule = typeof import('../../native/fs').default;

const loadNativeFsModule = (
  configure?: (deps: { NativeModules: typeof import('react-native').NativeModules }) => void,
) => {
  jest.resetModules();
  const reactNative = require('react-native') as typeof import('react-native');
  configure?.({
    NativeModules: reactNative.NativeModules,
  });
  return {
    reactNative,
    module: require('../../native/fs').default as NativeFsModule,
  };
};

describe('native/fs', () => {
  it('exposes native directory constants and forwards file operations to the bridge', async () => {
    const { reactNative, module } = loadNativeFsModule();
    reactNative.NativeModules.BundleDrop.fsExists.mockResolvedValue(true);
    reactNative.NativeModules.BundleDrop.fsReadFile.mockResolvedValue('content');

    expect(module.DocumentDirectoryPath).toBe('/mock/doc');
    expect(module.LibraryDirectoryPath).toBe('/mock/lib');

    await expect(module.exists('/tmp/file')).resolves.toBe(true);
    await expect(module.readFile('/tmp/file', 'utf8')).resolves.toBe('content');
    await module.writeFile('/tmp/file', 'abc', 'utf8');
    await module.mkdir('/tmp/dir');
    await module.unlink('/tmp/file');
    await module.moveFile('/tmp/a', '/tmp/b');

    expect(reactNative.NativeModules.BundleDrop.fsWriteFile).toHaveBeenCalledWith(
      '/tmp/file',
      'abc',
      'utf8'
    );
    expect(reactNative.NativeModules.BundleDrop.fsMkdir).toHaveBeenCalledWith('/tmp/dir');
    expect(reactNative.NativeModules.BundleDrop.fsUnlink).toHaveBeenCalledWith('/tmp/file');
    expect(reactNative.NativeModules.BundleDrop.fsMoveFile).toHaveBeenCalledWith('/tmp/a', '/tmp/b');
  });

  it('uses default encodings and falls back to empty directory constants when native values are missing', async () => {
    const { reactNative, module } = loadNativeFsModule(({ NativeModules }) => {
      NativeModules.BundleDrop.DocumentDirectoryPath = undefined as unknown as string;
      NativeModules.BundleDrop.LibraryDirectoryPath = undefined as unknown as string;
      NativeModules.BundleDrop.fsReadFile.mockResolvedValue('base64-content');
    });

    expect(module.DocumentDirectoryPath).toBe('');
    expect(module.LibraryDirectoryPath).toBe('');

    await expect(module.readFile('/tmp/file')).resolves.toBe('base64-content');
    await module.writeFile('/tmp/file', 'abc');

    expect(reactNative.NativeModules.BundleDrop.fsReadFile).toHaveBeenCalledWith('/tmp/file', 'utf8');
    expect(reactNative.NativeModules.BundleDrop.fsWriteFile).toHaveBeenCalledWith(
      '/tmp/file',
      'abc',
      'utf8',
    );
  });

  it('throws a clear error when the native module is not linked', async () => {
    const { module } = loadNativeFsModule(({ NativeModules }) => {
      NativeModules.BundleDrop = undefined as any;
    });

    await expect(module.exists('/tmp/file')).rejects.toThrow('native module is not linked');
    await expect(module.readFile('/tmp/f')).rejects.toThrow('native module is not linked');
    await expect(module.writeFile('/tmp/f', 'x')).rejects.toThrow('native module is not linked');
    await expect(module.mkdir('/tmp/d')).rejects.toThrow('native module is not linked');
    await expect(module.unlink('/tmp/f')).rejects.toThrow('native module is not linked');
    await expect(module.moveFile('/a', '/b')).rejects.toThrow('native module is not linked');
  });
});
