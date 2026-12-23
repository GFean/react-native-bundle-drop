import fs from 'fs';
import os from 'os';
import path from 'path';

import { buildStartupResource, writeStartupResource } from '../../../CLI/scripts/native/write-startup-config';
import { writeRuntimeDeliveryBootstrapLockfile } from '../../../runtime-delivery/bootstrapConfig';
import { withBundleDrop } from '../../../metro';
import contract from '../../../../test-fixtures/native-ota-startup-contract-v1.json';

describe('native startup config resource', () => {
  let projectRoot: string;
  const config = {
    serverUrl: 'https://api.example.test',
    org: { slug: 'example' },
    project: { name: 'Test', slug: 'playground' },
    channel: 'develop',
    startup: { waitMs: 1500, environment: 'production', policy: 'on-next-launch' },
  };

  function writeConfig(value: unknown) {
    fs.writeFileSync(path.join(projectRoot, 'bundle.drop.config.js'), `module.exports = ${JSON.stringify(value)};\n`);
  }

  beforeEach(() => {
    // Use a separate process-style evaluation for each overwrite of a CommonJS config.
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-drop-startup-config-'));
  });

  afterEach(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it('matches the native fixture, keeps canonical channel precedence, and omits inline trust', () => {
    writeConfig({ ...config, defaultChannel: 'legacy', runtimeDelivery: { publicKeys: 'spoofed' } });
    expect(buildStartupResource(projectRoot)).toEqual({
      content: `${JSON.stringify(contract.startupConfig)}\n`,
      warning: undefined,
    });
  });

  it('writes only an explicit channel while keeping the resource usable by a saved override', () => {
    writeConfig({ ...config, channel: undefined, defaultChannel: 'legacy' });
    expect(JSON.parse(buildStartupResource(projectRoot).content)).toMatchObject({
      channel: null,
      waitMs: 1500,
    });
  });

  it('exports only the trust configuration validated against the embedded project identity', async () => {
    const runtimeDelivery = {
      manifestBaseUrl: 'https://cdn.example.test',
      manifestAccessId: 'a'.repeat(30),
      publicKeys: { signed: { kty: 'EC' as const, crv: 'P-256' as const, x: 'a'.repeat(43), y: 'b'.repeat(43) } },
    };
    const project = { ...config.project, apiKey: 'public-download-key' };
    writeConfig({ ...config, project, authToken: 'private-session', runtimeDelivery: {} });
    await writeRuntimeDeliveryBootstrapLockfile({
      projectRoot,
      bootstrap: {
        schemaVersion: 1,
        project: { serverUrl: config.serverUrl, orgSlug: config.org.slug, projectSlug: project.slug },
        runtimeDelivery,
      },
    });
    const resource = buildStartupResource(projectRoot);
    expect(JSON.parse(resource.content)).toMatchObject({
      runtimeDelivery,
      project: { slug: 'playground', apiKey: 'public-download-key' },
    });
    expect(resource.content).not.toContain('private-session');
  });

  it('disables optional preflight from a bad trust lock while retaining Metro validation', () => {
    writeConfig(config);
    fs.mkdirSync(path.join(projectRoot, '.bundle-drop'));
    fs.writeFileSync(path.join(projectRoot, '.bundle-drop', 'runtime-delivery.lock.json'), '{}');
    expect(() => withBundleDrop({}, { projectRoot })).toThrow(/schemaVersion/);
    const resource = buildStartupResource(projectRoot);
    expect(resource.warning).toMatch(/trust could not be validated/i);
    expect(JSON.parse(resource.content)).toEqual({ schemaVersion: 1, waitMs: 0 });
  });

  it('uses the inert resource for an app that has not created its config yet', () => {
    const output = path.join(projectRoot, 'bundle-drop-startup-config.json');
    expect(writeStartupResource(projectRoot, output)).toBeUndefined();
    const previous = fs.statSync(output).mtimeMs;
    expect(writeStartupResource(projectRoot, output)).toBeUndefined();
    expect(fs.statSync(output).mtimeMs).toBe(previous);
    expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toEqual({ schemaVersion: 1, waitMs: 0 });
  });

  it('reports a config read error without exposing the local exception', () => {
    fs.writeFileSync(path.join(projectRoot, 'bundle.drop.config.js'), "throw new Error('private detail')");
    const resource = buildStartupResource(projectRoot);
    expect(resource.warning).toBe('Could not read bundle.drop.config.js.');
    expect(resource.content).not.toContain('private detail');
  });

  it.each([
    [null, /needs serverUrl/],
    [{ ...config, org: undefined }, /needs serverUrl/],
    [{ ...config, project: undefined }, /needs serverUrl/],
    [{ ...config, serverUrl: 'not a URL' }, /HTTP or HTTPS/],
    [{ ...config, serverUrl: 'ftp://server.example' }, /HTTP or HTTPS/],
    [{ ...config, serverUrl: 'https://user:secret@server.example' }, /without embedded credentials/],
    [{ ...config, rollback: { maxCrashCount: '4' } }, /out of range/],
    [{ ...config, rollback: { maxCrashCount: -1 } }, /out of range/],
    [{ ...config, rollback: { maxCrashCount: 2_147_483_648 } }, /out of range/],
    [{ ...config, rollback: { healthyAfterSec: '4' } }, /out of range/],
    [{ ...config, rollback: { healthyAfterSec: -1 } }, /out of range/],
    [{ ...config, project: { ...config.project, apiKey: 'x'.repeat(70_000) } }, /exceeds 64 KiB/],
  ])('disables preflight for an invalid resource', (invalidConfig, message) => {
    writeConfig(invalidConfig);
    const resource = buildStartupResource(projectRoot);
    expect(resource.warning).toMatch(message);
    expect(JSON.parse(resource.content)).toEqual({ schemaVersion: 1, waitMs: 0 });
  });

  it('writes explicit legacy recovery options and keeps the wait omitted when the app has not opted in', () => {
    writeConfig({
      ...config,
      startup: undefined,
      rollback: { healthCheckMode: 'manual', maxCrashCount: 5, healthyAfterSec: 2.5 },
    });
    expect(JSON.parse(buildStartupResource(projectRoot).content)).toMatchObject({
      waitMs: 0,
      options: { environment: null, policy: 'manual', enabled: true, checkOnly: false },
      rollback: { healthCheckMode: 'manual', maxCrashCount: 5, healthyAfterSec: 2.5 },
    });
  });

  it('replaces an earlier active resource with an inert one when optional startup settings become invalid', () => {
    const output = path.join(projectRoot, 'build', 'bundle-drop-startup-config.json');
    writeConfig(config);
    expect(writeStartupResource(projectRoot, output)).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(output, 'utf8')).waitMs).toBe(1500);

    const invalid = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-drop-invalid-startup-'));
    try {
      fs.writeFileSync(path.join(invalid, 'bundle.drop.config.js'),
        `module.exports = ${JSON.stringify({ ...config, startup: { waitMs: -1 } })};`);
      expect(writeStartupResource(invalid, output)).toMatch(/invalid/i);
      expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toEqual({ schemaVersion: 1, waitMs: 0 });
    } finally {
      fs.rmSync(invalid, { recursive: true, force: true });
    }
  });
});
