import { NativeModules } from 'react-native';

type ExpoNativeIdentityConstants = {
  appVersion?: unknown;
  appBuildVersion?: unknown;
};

export function resolveExpoNativeRuntimeVersion(
  source: 'appVersion' | 'nativeVersion',
): string | undefined {
  const identity = NativeModules.BundleDropExpoIdentity as
    | ExpoNativeIdentityConstants
    | undefined;
  const appVersion = identity?.appVersion;
  const appBuildVersion = identity?.appBuildVersion;
  if (
    typeof appVersion !== 'string' || !appVersion.trim() ||
    typeof appBuildVersion !== 'string' || !appBuildVersion.trim()
  ) {
    return undefined;
  }
  return source === 'appVersion'
    ? appVersion
    : `${appVersion}(${appBuildVersion})`;
}
