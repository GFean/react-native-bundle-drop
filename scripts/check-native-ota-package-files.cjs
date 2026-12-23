const androidSources = [
  'BundleDropBoundedDownloader.kt',
  'BundleDropBundleVerifier.kt',
  'BundleDropFileOps.kt',
  'BundleDropModule.kt',
  'BundleDropNativePaths.kt',
  'BundleDropOtaAuthority.kt',
  'BundleDropOtaDelivery.kt',
  'BundleDropOtaInstaller.kt',
  'BundleDropOtaPrefs.kt',
  'BundleDropOtaResolver.kt',
  'BundleDropOtaScope.kt',
  'BundleDropRuntimeCrypto.kt',
  'BundleDropStartupOta.kt',
  'BundleDropStartupRecovery.kt',
  'BundleDropXdeltaNative.kt',
];

const iosSources = [
  'BundleDropBridge.m',
  'BundleDropBundleVerifier.swift',
  'BundleDropFileOps.swift',
  'BundleDropLocator.h',
  'BundleDropLocator.m',
  'BundleDropLocator.swift',
  'BundleDropModule.swift',
  'BundleDropNativeOta.swift',
  'BundleDropOtaConfiguration.swift',
  'BundleDropOtaDelivery.swift',
  'BundleDropOtaHTTP.swift',
  'BundleDropOtaInstaller.swift',
  'BundleDropOtaManifest.swift',
  'BundleDropOtaResolver.swift',
  'BundleDropOtaScope.swift',
  'BundleDropRuntimeCrypto.swift',
  'BundleDropStartupRecovery.swift',
  'BundleDropStartupRecoveryAdapter.swift',
  'BundleDropZipExtractor.h',
  'BundleDropZipExtractor.m',
];

const otaPackageFiles = [
  ...androidSources.map(file => `android/src/main/java/com/bundledrop/${file}`),
  ...iosSources.map(file => `ios/${file}`),
  'android/src/main/cpp/CMakeLists.txt',
  'android/src/main/cpp/bundle_drop_xdelta_jni.c',
  'third_party/xdelta/bundle_drop_xdelta.c',
  'third_party/xdelta/bundle_drop_xdelta.h',
  'third_party/xdelta/xdelta3/config.h',
  'third_party/xdelta/xdelta3/xdelta3-cfgs.h',
  'third_party/xdelta/xdelta3/xdelta3-decode.h',
  'third_party/xdelta/xdelta3/xdelta3-hash.h',
  'third_party/xdelta/xdelta3/xdelta3-internal.h',
  'third_party/xdelta/xdelta3/xdelta3-list.h',
  'third_party/xdelta/xdelta3/xdelta3.c',
  'third_party/xdelta/xdelta3/xdelta3.h',
  'expo/android/src/main/java/com/bundledrop/expo/BundleDropExpoActivityHandler.java',
  'expo/android/src/main/java/com/bundledrop/expo/BundleDropExpoReactNativeHostHandler.kt',
  'expo/ios/Sources/BundleDropExpoReactDelegateHandler.swift',
  'expo/bundle-drop-expo-gradle-plugin/src/main/groovy/com/bundledrop/gradle/BundleDropExpoPlugin.groovy',
  'expo/bundle-drop-expo-gradle-plugin/src/main/groovy/com/bundledrop/gradle/GenerateBundleDropBuildIdentityTask.groovy',
  'plugin/withBundleDrop.js',
  'plugin/xcodeBuildPhase.js',
  'lib/CLI/scripts/native/android-launcher-wiring.js',
  'lib/CLI/scripts/native/startup-host-wiring.js',
  'lib/CLI/scripts/native/write-startup-config.js',
  'lib/native/ota.js',
  'lib/projectStartupOptions.js',
];

const retiredJsPipeline = [
  /^lib\/(?:install|patch-engine)\//,
  /^lib\/scripts\/download-bundle\.(?:js|d\.ts)$/,
  /^lib\/patchAlgorithms\.(?:js|d\.ts)$/,
  /^lib\/runtime-delivery\/(?:artifactCapability|authorityLeaseVerifier|encoding|heartbeat|localResolver|manifestState|manifestVerifier|runtimeDelivery|types)\.(?:js|d\.ts)$/,
];

function checkNativeOtaPackageFiles(entries) {
  const files = new Set(entries);
  const missing = otaPackageFiles.filter(file => !files.has(file));
  if (missing.length) {
    throw new Error(`missing native OTA files: ${missing.join(', ')}`);
  }
  const retired = [...files].filter(file => retiredJsPipeline.some(pattern => pattern.test(file)));
  if (retired.length) {
    throw new Error(`retired JavaScript OTA files: ${retired.join(', ')}`);
  }
}

module.exports = { checkNativeOtaPackageFiles };
