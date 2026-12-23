import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { applyExpoConfigurationChanges, restoreExpoConfiguration } from '../../../CLI/scripts/expo/configure-expo';
import { planStockAndroidLauncher } from '../../../CLI/scripts/native/android-launcher-wiring';
import { wireAndroidStartup } from '../../../CLI/scripts/native/startup-host-wiring';

const activityBase = 'android/app/src/main/java/dev/example/app/MainActivity';
const launcherPath = 'android/app/src/main/java/dev/example/app/BundleDropStartupActivity.java';
const manifestPath = 'android/app/src/main/AndroidManifest.xml';
const filter = [
  '<intent-filter>',
  '  <action android:name="android.intent.action.MAIN" />',
  '  <category android:name="android.intent.category.LAUNCHER" />',
  '</intent-filter>',
].join('\n');
const activity = '<activity android:name=".MainActivity" android:label="@string/app_name" android:launchMode="singleTask" android:exported="true">';
const manifest = [
  '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
  '  <application android:name=".MainApplication">',
  `    ${activity}`,
  '      <!-- Launcher for the app -->',
  `      ${filter}`,
  '    </activity>',
  '  </application>',
  '</manifest>',
].join('\n');
const kotlin = 'package dev.example.app\nclass MainActivity : ReactActivity() {\n}\n';
const java = 'package dev.example.app;\nclass MainActivity extends ReactActivity {\n}\n';

describe('stock Android async launcher wiring', () => {
  let root: string;

  function write(relative: string, content: string) {
    const destination = path.join(root, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content);
  }

  function plan(language: 'kt' | 'java' = 'kt', main = language === 'kt' ? kotlin : java) {
    return planStockAndroidLauncher(root, new Map([
      [`${activityBase}.${language}`, wireAndroidStartup(main, language)],
    ]));
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-drop-android-launcher-'));
    write(manifestPath, manifest);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each(['kt', 'java'] as const)('moves only the launcher filter for a stock %s activity', (language) => {
    const result = plan(language);
    expect(result.kind).toBe('planned');
    const [launcher, manifestChange] = result.changes;
    expect(launcher.file).toBe(launcherPath);
    expect(launcher.updated).toContain('BundleDropNativePaths.prepareStartup(');
    expect(launcher.updated).toContain('target.setClass(this, MainActivity.class);');
    expect(manifestChange.updated).toContain(activity);
    expect(manifestChange.updated).toContain('<!-- Launcher for the app -->');
    const newLauncher = manifestChange.updated.split('android:name=".BundleDropStartupActivity"')[1];
    expect(newLauncher).toContain('android:label="@string/app_name"');
    expect(newLauncher).toContain('android.intent.category.LAUNCHER');
    expect(manifestChange.updated.match(/android.intent.category.LAUNCHER/g)).toHaveLength(1);
  });

  it('supports stock debug overlays and is idempotent after applying both files', () => {
    write('android/app/src/debug/AndroidManifest.xml', '<manifest><application android:usesCleartextTraffic="true" /></manifest>');
    const { changes } = plan();
    const transaction = applyExpoConfigurationChanges({ projectRoot: root, changes, allowBareAndroidLauncher: true });
    expect(plan()).toEqual({ kind: 'ready', changes: [] });
    restoreExpoConfiguration(transaction);
    expect(fs.existsSync(path.join(root, launcherPath))).toBe(false);
    expect(fs.readFileSync(path.join(root, manifestPath), 'utf8')).toBe(manifest);
  });

  it('preserves a fully qualified activity and CRLF manifest line endings', () => {
    write(manifestPath, manifest.replace('.MainActivity', 'dev.example.app.MainActivity').replace(/\n/g, '\r\n'));
    const result = plan();
    expect(result.kind).toBe('planned');
    const updated = result.changes.find(change => change.file === manifestPath)?.updated;
    expect(updated).toContain('android:name="dev.example.app.MainActivity"');
    expect(updated).toContain('\r\n');
    expect(updated?.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it.each([
    manifest.replace(filter, filter + '<intent-filter><action android:name="android.intent.action.VIEW" /></intent-filter>'),
    manifest.replace('</application>', '<activity-alias android:name=".Alternate" /></application>'),
    manifest.replace('</application>', '<activity android:name=".Other" /></application>'),
    manifest.replace('android:launchMode', 'android:taskAffinity="dev.other" android:launchMode'),
    manifest.replace('android:exported="true"', 'android:exported="true" android:exported="false"'),
  ])('leaves custom routing untouched', (custom) => {
    write(manifestPath, custom);
    expect(plan()).toEqual({ kind: 'manual', changes: [] });
  });

  it.each([
    ['no launcher intent filter', manifest.replace(filter, '')],
    ['only an overlay application', '<manifest><application android:usesCleartextTraffic="true" /></manifest>'],
    ['an activity outside the application', manifest.replace('</manifest>', '<activity android:name=".Other" /></manifest>')],
    ['a second full activity declaration', manifest.replace('</application>', '<activity android:name=".Other"></activity></application>')],
    ['an inline activity opening tag', manifest.replace(`\n    ${activity}`, ` ${activity}`)],
  ])('leaves the manifest unchanged with %s', (_description, custom) => {
    write(manifestPath, custom);
    expect(plan()).toEqual({ kind: 'manual', changes: [] });
    expect(fs.readFileSync(path.join(root, manifestPath), 'utf8')).toBe(custom);
  });

  it('leaves variant routing and partially generated changes untouched', () => {
    write('android/app/src/release/AndroidManifest.xml', '<manifest><application><activity android:name=".Other" /></application></manifest>');
    expect(plan().kind).toBe('manual');
    fs.unlinkSync(path.join(root, 'android/app/src/release/AndroidManifest.xml'));
    write(launcherPath, 'User-owned Activity');
    expect(plan().kind).toBe('manual');
  });

  it('requires both generated files before recognizing an existing launcher', () => {
    const generatedManifest = plan().changes.find(change => change.file === manifestPath);
    expect(generatedManifest).toBeDefined();
    write(manifestPath, generatedManifest!.updated);
    expect(plan()).toEqual({ kind: 'manual', changes: [] });
  });

  it('leaves mismatched Kotlin packages, missing bundle-loader setup, and missing manifests manual', () => {
    expect(plan('kt', kotlin.replace('dev.example.app', 'dev.other.app')).kind).toBe('manual');
    expect(planStockAndroidLauncher(root, new Map([[`${activityBase}.kt`, kotlin]])).kind).toBe('manual');
    fs.unlinkSync(path.join(root, manifestPath));
    expect(plan().kind).toBe('manual');
  });

  it('recognizes an app-owned async hook without trying to rewrite its manifest', () => {
    const custom = kotlin.replace('\n}', '\n  fun gate() { BundleDropNativePaths.prepareStartup(this, startReact) }\n}');
    expect(plan('kt', custom)).toEqual({ kind: 'ready', changes: [] });
  });

  it('requires the Android path to be scoped to deterministic bare setup', () => {
    const { changes } = plan();
    expect(() => applyExpoConfigurationChanges({ projectRoot: root, changes })).toThrow('setup allowlist');
    expect(fs.existsSync(path.join(root, launcherPath))).toBe(false);
  });

  it('rolls back the generated source if the manifest changes after preview', () => {
    const { changes } = plan();
    const userManifest = manifest + '\n<!-- edited after preview -->';
    write(manifestPath, userManifest);
    expect(() => applyExpoConfigurationChanges({
      projectRoot: root,
      changes,
      allowBareAndroidLauncher: true,
    })).toThrow('File changed since Expo setup preview');
    expect(fs.existsSync(path.join(root, launcherPath))).toBe(false);
    expect(fs.readFileSync(path.join(root, manifestPath), 'utf8')).toBe(userManifest);
  });
});
