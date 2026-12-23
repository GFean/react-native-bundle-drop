'use strict';

const path = require('node:path');
const {
  AndroidConfig,
  IOSConfig,
  WarningAggregator,
  withAndroidManifest,
  withDangerousMod,
  withInfoPlist,
  withXcodeProject,
} = require('expo/config-plugins');

const {
  hasNativeStartupHook,
  wireExpoIosSceneStartup,
  wireIosStartup,
} = require('../lib/CLI/scripts/native/startup-host-wiring');
const { inspectProjectFile, writeProjectFileAtomically } = require('../lib/CLI/scripts/safe-file-transaction');
const { assertExpoUpdatesDoesNotOwnStartup } = require('./expoUpdates');
const { addAndroidEnabledMarker, addIosEnabledMarker } = require('./markers');
const { ensureBundleDropBuildPhase } = require('./xcodeBuildPhase');

function updateStartupSource(projectRoot, filePath, wire, platform) {
  const relativePath = path.relative(projectRoot, filePath).split(path.sep).join('/');
  const source = inspectProjectFile(projectRoot, relativePath);
  if (!source.exists) return false;
  const updated = wire(source.content);
  if (updated === source.content) return hasNativeStartupHook(updated, platform);
  writeProjectFileAtomically(projectRoot, relativePath, updated, source.mode);
  return true;
}

function withBundleDrop(config) {
  assertExpoUpdatesDoesNotOwnStartup(config);

  config = withInfoPlist(config, (modConfig) => {
    modConfig.modResults = addIosEnabledMarker(modConfig.modResults);
    return modConfig;
  });

  config = withXcodeProject(config, (modConfig) => {
    modConfig.modResults = ensureBundleDropBuildPhase(modConfig.modResults);
    return modConfig;
  });

  config = withDangerousMod(config, ['ios', (modConfig) => {
    const { projectRoot } = modConfig.modRequest;
    try {
      const appDelegate = IOSConfig.Paths.getAppDelegate(projectRoot);
      const scenePath = path.join(path.dirname(appDelegate.path), 'SceneDelegate.swift');
      const language = appDelegate.language === 'swift' ? 'swift' : 'objc';
      if (updateStartupSource(projectRoot, appDelegate.path, source => wireIosStartup(source, language), 'ios') ||
          updateStartupSource(projectRoot, scenePath, wireExpoIosSceneStartup, 'ios')) return modConfig;
    } catch {
      // Custom hosts can keep their ordinary startup path.
    }
    WarningAggregator.addWarningIOS(
      'bundle-drop',
      'Bundle Drop could not wire the native root startup hook. Follow the manual native startup setup.',
    );
    return modConfig;
  }]);

  return withAndroidManifest(config, (modConfig) => {
    modConfig.modResults = addAndroidEnabledMarker(
      AndroidConfig,
      modConfig.modResults,
    );
    return modConfig;
  });
}

module.exports = withBundleDrop;
