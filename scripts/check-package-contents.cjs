#!/usr/bin/env node

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const projectRoot = process.cwd();
const { checkCliIsolation } = require('./check-cli-isolation.cjs');
const { checkFingerprintPackageFiles } = require('./check-fingerprint-package-files.cjs');
const { checkNativeOtaPackageFiles } = require('./check-native-ota-package-files.cjs');
checkCliIsolation(projectRoot, [
  'lib/index.js', 'lib/bootstrap.js', 'lib/index.d.ts', 'lib/metro.js', 'lib/metro.d.ts', 'app.plugin.js',
  'src/index.tsx', 'src/bootstrap.ts', 'src/metro.ts',
]);
const { buildPackage } = require('./build-package.cjs');
const packageDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-drop-package-check-'));
let packResult;
try {
  packResult = buildPackage(packageDirectory);
  const inspection = spawnSync(process.execPath, [
    path.join(__dirname, 'inspect-package-tarball.cjs'),
    path.join(packageDirectory, packResult.filename),
  ], { stdio: 'inherit' });
  if (inspection.error) throw inspection.error;
  if (inspection.status !== 0) throw new Error('The built tarball failed inspection.');
} finally {
  fs.rmSync(packageDirectory, { recursive: true, force: true });
}

const packedEntries = packResult.files || [];
const packedFiles = new Map(packedEntries.map(file => [file.path, file]));
checkFingerprintPackageFiles(packedFiles.keys());
checkNativeOtaPackageFiles(packedFiles.keys());

const blockedPathPatterns = [
  /(^|\/)\.DS_Store$/,
  /(^|\/)\.bundle-drop(\/|$)/,
  /(^|\/)\.bundledrop-backup(\/|$)/,
  /(^|\/)\.env(?:\.[^/]*)?$/,
  /(^|\/)\.harness(\/|$)/,
  /(^|\/)\.husky(\/|$)/,
  /(^|\/)\.npmrc$/,
  /(^|\/)android\/src\/(?:androidTest|test)(\/|$)/,
  /(^|\/)android\/standalone\.gradle$/,
  /(^|\/)coverage(\/|$)/,
  /(^|\/)evidence(\/|$)/,
  /(^|\/)examples(\/|$)/,
  /(^|\/)fixtures(\/|$)/,
  /(^|\/)ios-tests(\/|$)/,
  /(^|\/)lib\/CLI\/scripts\/aipowered\/(?:apply-plan|init-native-config)\.(?:js|d\.ts)\/?$/,
  /(^|\/)lib\/CLI\/scripts\/init-metro-config\.(?:js|d\.ts)\/?$/,
  /(^|\/)scripts\/harness(\/|$)/,
  /(^|\/)scripts\/run-codeql-local\.cjs$/,
  /(^|\/)security(\/|$)/,
  /(^|\/)src\/tests(\/|$)/,
  /\.tgz$/,
];

const blockedFiles = packedEntries
  .map(file => file.path)
  .filter(filePath => blockedPathPatterns.some(pattern => pattern.test(filePath)));

if (blockedFiles.length > 0) {
  console.error('Blocked files would be published:');
  blockedFiles.forEach(filePath => console.error(`  ${filePath}`));
  process.exit(1);
}

const requiredFiles = [
  'docs/native-fingerprint.md',
  'docs/native-startup-setup.md',
  'README.md',
  'app.plugin.js',
  'BundleDrop.podspec',
  'BundleDropExpo.podspec',
  'expo-module.config.json',
  'react-native.config.js',
  'android/build.gradle',
  'android/src/main/AndroidManifest.xml',
  'plugin/index.js',
  'expo/android/build.gradle',
  'expo/android/src/main/AndroidManifest.xml',
  'expo/android/src/main/java/com/bundledrop/expo/BundleDropExpoConfiguration.kt',
  'expo/android/src/main/java/com/bundledrop/expo/BundleDropExpoIdentityModule.kt',
  'expo/android/src/main/java/com/bundledrop/expo/BundleDropExpoPackage.kt',
  'expo/bundle-drop-expo-gradle-plugin/build.gradle',
  'expo/ios/Sources/BundleDropExpoIdentity.m',
  'lib/index.d.ts',
  'lib/index.js',
  'lib/metro.d.ts',
  'lib/metro.js',
  'lib/CLI/cli.js',
  'lib/CLI/scripts/sight-artifacts.js',
  'lib/CLI/scripts/sight-cli.js',
  'lib/CLI/scripts/sight-session.js',
  'lib/CLI/scripts/sight-compare/run.js',
  'lib/CLI/scripts/sight-compare/snapshot.js',
  'lib/CLI/scripts/sight-compare/metadata.js',
  'lib/CLI/scripts/expo/write-build-receipt.js',
  'lib/CLI/scripts/expo/write-eas-build-receipt.js',
  'lib/CLI/scripts/native/write-runtime-identity.js',
  'third_party/xdelta/NOTICE',
  'third_party/xdelta/PROVENANCE.md',
  'third_party/xdelta/xdelta3/LICENSE',
];

const missingFiles = requiredFiles.filter(filePath => !packedFiles.has(filePath));
if (missingFiles.length > 0) {
  console.error('Required package files are missing:');
  missingFiles.forEach(filePath => console.error(`  ${filePath}`));
  process.exit(1);
}

const cliEntry = packedFiles.get('lib/CLI/cli.js');
if (!cliEntry || (cliEntry.mode & 0o111) === 0) {
  console.error('The bundle-drop CLI must be executable in the npm package.');
  process.exit(1);
}

const cliContents = fs.readFileSync(path.join(projectRoot, 'lib/CLI/cli.js'), 'utf8');
if (!cliContents.includes('Ship OTA Updates with Confidence')) {
  console.error('The bundle-drop CLI must use the public marketing headline.');
  process.exit(1);
}
if (/\.command\(['"]init-(?:native|metro)['"]\)/.test(cliContents)) {
  console.error('Legacy setup commands must not ship in the bundle-drop CLI.');
  process.exit(1);
}

const packageJson = JSON.parse(
  fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'),
);
const expectedExports = {
  '.': {
    types: './lib/index.d.ts',
    default: './lib/index.js',
  },
  './metro': {
    types: './lib/metro.d.ts',
    default: './lib/metro.js',
  },
  './app.plugin.js': './app.plugin.js',
  './package.json': './package.json',
};
const expectedScripts = new Set([
  'clean',
  'build',
  'test',
  'typecheck',
  'test:cli:compat',
  'test:types:consumer',
  'test:coverage',
  'coverage:check',
  'coverage:gate',
  'test:android',
  'test:android:device',
  'test:ios',
  'test:expo:plugin',
  'package:check',
  'package:build',
  'audit:production',
  'codeql:local:fast',
  'codeql:local:full',
  'codeql:local:compare',
  'verify:quick',
  'verify:native',
  'verify:release',
  'prepack',
  'prepublishOnly',
]);

const metadataErrors = [];
const stableVersionPattern = /^\d+\.\d+\.\d+$/;
if (!stableVersionPattern.test(packageJson.version)) {
  metadataErrors.push('version must be a stable semantic version.');
}
if (!stableVersionPattern.test(packageJson.nativeVersion)) {
  metadataErrors.push('nativeVersion must be a stable semantic version.');
}
if (packageJson.publishConfig?.access !== 'public') {
  metadataErrors.push('publishConfig.access must be public.');
}
if (JSON.stringify(packageJson.exports) !== JSON.stringify(expectedExports)) {
  metadataErrors.push('package exports do not match the supported public contract.');
}
if (packageJson.scripts?.prepack !== 'npm run build') {
  metadataErrors.push('prepack must run npm run build.');
}
if (packageJson.scripts?.prepublishOnly !== 'npm run verify:release') {
  metadataErrors.push('prepublishOnly must run the complete release verification.');
}
if (packageJson.husky || packageJson.devDependencies?.husky || packageJson.scripts?.prepare) {
  metadataErrors.push('Husky must not run or ship as part of the public package lifecycle.');
}
if (packageJson['create-react-native-library']) {
  metadataErrors.push('Unused package scaffold metadata must be removed.');
}

const actualScripts = Object.keys(packageJson.scripts || {});
const unexpectedScripts = actualScripts.filter(script => !expectedScripts.has(script));
const missingScripts = [...expectedScripts].filter(script => !actualScripts.includes(script));
if (unexpectedScripts.length > 0) {
  metadataErrors.push(`unexpected package scripts: ${unexpectedScripts.join(', ')}`);
}
if (missingScripts.length > 0) {
  metadataErrors.push(`missing package scripts: ${missingScripts.join(', ')}`);
}

if (metadataErrors.length > 0) {
  console.error('Public package metadata validation failed:');
  metadataErrors.forEach(error => console.error(`  ${error}`));
  process.exit(1);
}

const { findPackageContentLeaks } = require('./check-package-content-leaks.cjs');
const contentLeaks = findPackageContentLeaks(projectRoot, packedFiles.keys());
if (contentLeaks.length > 0) {
  console.error('Blocked content would be published:');
  contentLeaks.forEach(leak => console.error(`  ${leak}`));
  process.exit(1);
}

console.log(
  `npm package check passed: ${packResult.entryCount} files, ${packResult.size} packed bytes, ${packResult.unpackedSize} unpacked bytes.`,
);
