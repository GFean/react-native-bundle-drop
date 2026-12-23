describe('fs/installId', () => {
  it('uses the install ID assigned by the native delivery pipeline', async () => {
    jest.resetModules();
    const getOtaInstallId = jest.fn(async () => 'install-native-id');
    jest.doMock('react-native', () => ({
      ...jest.requireActual('react-native'),
      NativeModules: { BundleDrop: { nativeOtaProtocolVersion: 1, getOtaInstallId } },
    }));
    try {
      const { getOrCreateInstallId } = require('../../fs/installId');
      await expect(getOrCreateInstallId()).resolves.toBe('install-native-id');
      expect(getOtaInstallId).toHaveBeenCalledTimes(1);
    } finally {
      jest.unmock('react-native');
    }
  });
});
