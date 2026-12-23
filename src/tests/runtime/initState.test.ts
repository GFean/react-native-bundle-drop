jest.mock('../../context', () => ({
  defaultChannel: 'General',
}));

let runtime: typeof import('../../runtime/initState');

describe('runtime/initState', () => {
  beforeEach(() => {
    jest.isolateModules(() => { runtime = require('../../runtime/initState'); });
  });

  it('requires initialization before runtime config can be read', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(runtime.hasBundleDropBeenInitialized()).toBe(false);
    expect(runtime.getBundleDropRuntimeConfig()).toBeNull();
    expect(runtime.getBundleDropRuntimeConfigOrWarn()).toBeNull();
    expect(runtime.getBundleDropRuntimeConfigOrWarn()).toBeNull();
    expect(() => runtime.assertBundleDropInitialized()).toThrow(
      'BundleDrop has not been initialized',
    );

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(runtime.BUNDLE_DROP_NOT_INITIALIZED_MESSAGE);
    warnSpy.mockRestore();
  });

  it('normalizes init config, trims strings, and defaults channel/policy/checkOnly', () => {
    expect(
      runtime.resolveBundleDropRuntimeConfig({
        environment: '  production  ',
      }),
    ).toEqual({
      environment: 'production',
      enabled: true,
      channelName: 'General',
      policy: 'manual',
      onStatusUpdate: undefined,
      onRuntimeDeliveryDiagnostic: undefined,
      checkOnly: false,
    });

    const onStatusUpdate = jest.fn();
    const initialized = runtime.initializeBundleDropRuntime({
      environment: 'staging',
      channelName: '  Beta ',
      policy: 'immediate',
      onStatusUpdate,
      checkOnly: true,
    });

    expect(initialized).toEqual({
      alreadyInitialized: false,
      config: {
        environment: 'staging',
        enabled: true,
        channelName: 'Beta',
        policy: 'immediate',
        onStatusUpdate,
        onRuntimeDeliveryDiagnostic: undefined,
        checkOnly: true,
      },
    });
    expect(runtime.hasBundleDropBeenInitialized()).toBe(true);
    expect(runtime.getBundleDropRuntimeConfig()).toEqual(initialized.config);
    expect(runtime.assertBundleDropInitialized()).toEqual(initialized.config);
  });

  it('rejects invalid environments and different re-init config while allowing callback refresh on same config', () => {
    expect(() =>
      runtime.initializeBundleDropRuntime({
        environment: 123 as unknown as string,
      }),
    ).toThrow('requires a string environment');
    expect(() =>
      runtime.initializeBundleDropRuntime({
        environment: '   ',
      }),
    ).toThrow('requires a non-empty environment');

    const firstStatusHandler = jest.fn();
    const firstDiagnosticHandler = jest.fn();
    runtime.initializeBundleDropRuntime({
      environment: 'production',
      channelName: 'General',
      onStatusUpdate: firstStatusHandler,
      onRuntimeDeliveryDiagnostic: firstDiagnosticHandler,
    });

    const secondStatusHandler = jest.fn();
    const secondDiagnosticHandler = jest.fn();
    const reinitialized = runtime.initializeBundleDropRuntime({
      environment: 'production',
      channelName: 'General',
      onStatusUpdate: secondStatusHandler,
      onRuntimeDeliveryDiagnostic: secondDiagnosticHandler,
    });

    expect(reinitialized.alreadyInitialized).toBe(true);
    expect(reinitialized.config.onStatusUpdate).toBe(secondStatusHandler);
    expect(reinitialized.config.onRuntimeDeliveryDiagnostic).toBe(secondDiagnosticHandler);

    expect(runtime.setBundleDropChannel('  Beta ')).toEqual({
      environment: 'production',
      enabled: true,
      channelName: 'Beta',
      policy: 'manual',
      onStatusUpdate: secondStatusHandler,
      onRuntimeDeliveryDiagnostic: secondDiagnosticHandler,
      checkOnly: false,
    });
    expect(runtime.getBundleDropRuntimeConfig()).toEqual({
      environment: 'production',
      enabled: true,
      channelName: 'Beta',
      policy: 'manual',
      onStatusUpdate: secondStatusHandler,
      onRuntimeDeliveryDiagnostic: secondDiagnosticHandler,
      checkOnly: false,
    });

    const afterChannelSwitch = runtime.initializeBundleDropRuntime({
      environment: 'production',
      channelName: 'General',
    });
    expect(afterChannelSwitch.alreadyInitialized).toBe(true);
    expect(afterChannelSwitch.config.channelName).toBe('Beta');

    expect(() =>
      runtime.initializeBundleDropRuntime({
        environment: 'production',
        channelName: 'Beta',
      }),
    ).toThrow('different runtime config');

    expect(() => runtime.setBundleDropChannel('   ')).toThrow('requires a non-empty channelName');

  });

  it('supports a disabled runtime config and warns once when read', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const initialized = runtime.initializeBundleDropRuntime({
      environment: 'development',
      enabled: false,
      channelName: 'Dev',
    });

    expect(initialized.config).toEqual({
      environment: 'development',
      enabled: false,
      channelName: 'Dev',
      policy: 'manual',
      onStatusUpdate: undefined,
      onRuntimeDeliveryDiagnostic: undefined,
      checkOnly: false,
    });
    expect(runtime.getBundleDropRuntimeConfigOrWarn()).toEqual(initialized.config);
    expect(runtime.getBundleDropRuntimeConfigOrWarn()).toEqual(initialized.config);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(runtime.BUNDLE_DROP_DISABLED_MESSAGE);

    warnSpy.mockRestore();
  });
});
