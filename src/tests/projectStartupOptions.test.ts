import { inspectProjectStartupOptions, resolveProjectChannel } from '../projectStartupOptions';

describe('project startup options', () => {
  it('uses the canonical channel ahead of the legacy value', () => {
    expect(resolveProjectChannel({ channel: ' Beta ', defaultChannel: 'General' })).toBe('Beta');
    expect(resolveProjectChannel({ channel: ' ', defaultChannel: ' General ' })).toBe('General');
  });

  it('leaves a legacy-only channel unavailable to native preflight', () => {
    expect(inspectProjectStartupOptions({ defaultChannel: 'legacy' })).toEqual({
      channel: null, waitMs: 0, environment: null, enabled: true, policy: 'manual', checkOnly: false,
    });
    expect(inspectProjectStartupOptions(null).channel).toBeNull();
  });

  it('uses opted-in startup policy and typed options', () => {
    const options = inspectProjectStartupOptions({
      channel: ' staging ',
      startup: { waitMs: 800, environment: ' qa ', policy: 'immediate', enabled: true, checkOnly: true },
    });
    expect(options).toEqual({
      channel: 'staging', waitMs: 800, environment: 'qa', policy: 'immediate', enabled: true, checkOnly: true,
    });
  });

  it('requires an environment only for opted-in automatic checks', () => {
    expect(inspectProjectStartupOptions({ startup: { waitMs: 10, policy: 'on-next-launch' } }))
      .toMatchObject({ waitMs: 0, warning: expect.stringContaining('environment is required') });
    expect(inspectProjectStartupOptions({ startup: { waitMs: 10, policy: 'immediate', enabled: false } }))
      .toMatchObject({ waitMs: 10, enabled: false });
    expect(inspectProjectStartupOptions({ startup: { waitMs: 10, policy: 'manual' } }))
      .toMatchObject({ waitMs: 10, policy: 'manual' });
  });

  it.each([
    { channel: '' },
    { startup: true },
    { startup: { waitMs: null } },
    { startup: { waitMs: '800' } },
    { startup: { waitMs: 1.5 } },
    { startup: { waitMs: -1 } },
    { startup: { waitMs: 2_147_483_648 } },
    { startup: { policy: 'unsafe' } },
    { startup: { enabled: 'false' } },
    { startup: { checkOnly: 'false' } },
    { startup: { environment: '' } },
  ])('disables only native preflight for invalid optional settings (%j)', config => {
    expect(inspectProjectStartupOptions(config))
      .toMatchObject({ waitMs: 0, warning: expect.stringContaining('Invalid Bundle Drop startup config') });
  });
});
