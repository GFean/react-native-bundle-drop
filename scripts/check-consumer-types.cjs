#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (process.argv.length !== 3) {
  console.error('Usage: node scripts/check-consumer-types.cjs <npm tarball>');
  process.exit(1);
}

const tarball = path.resolve(process.argv[2]);
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-drop-consumer-types-'));
const env = { ...process.env };
delete env.NODE_PATH;
delete env.NODE_OPTIONS;

try {
  fs.writeFileSync(path.join(fixture, 'package.json'), '{"private":true}\n');
  fs.writeFileSync(path.join(fixture, 'index.ts'), `
import { BundleDrop, checkForUpdate, useBundleDrop } from '@gfean/react-native-bundle-drop';
import type { BundleDropInitOptions, BundleInfo, UpdatePolicy } from '@gfean/react-native-bundle-drop';
import withBundleDropExpo, { withBundleDropBare } from '@gfean/react-native-bundle-drop/metro';
import type { BundleDropMetroConfig } from '@gfean/react-native-bundle-drop/metro';

const policy: UpdatePolicy = 'on-next-launch';
const options: BundleDropInitOptions = { environment: 'staging', policy };
BundleDrop.init(options);
void checkForUpdate();
const info: BundleInfo | null = useBundleDrop().installedInfo;
void info;
const config = { resolver: {}, projectCustomField: true } satisfies BundleDropMetroConfig;
const field: boolean = withBundleDropBare(config).projectCustomField;
void field;
void withBundleDropExpo(config).then(result => result.projectCustomField);
`);
  const options = { cwd: fixture, env, stdio: 'inherit' };
  execFileSync('npm', [
    'install', tarball, '@types/react@18', '@types/node@24', '--ignore-scripts',
    '--legacy-peer-deps', '--no-audit', '--no-fund',
  ], { ...options, shell: process.platform === 'win32' });
  const tsc = require.resolve('typescript/bin/tsc');
  const base = [tsc, '--strict', '--noEmit', '--target', 'ES2020', 'index.ts'];
  execFileSync(process.execPath, [...base, '--module', 'Node16'], options);
  execFileSync(process.execPath, [...base, '--module', 'ESNext', '--moduleResolution', 'Bundler'], options);
  console.log('Installed consumer types passed for the root and Metro exports in Node16 and Bundler mode.');
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
