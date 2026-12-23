package com.bundledrop.expo;

import android.content.pm.ApplicationInfo;
import com.bundledrop.BundleDropNativePaths;
import com.facebook.react.ReactActivity;
import com.facebook.react.ReactHost;
import com.facebook.react.ReactNativeHost;
import expo.modules.core.interfaces.ReactActivityHandler;

/** Expo changed its delay-handler host type after SDK 54. */
final class BundleDropExpoActivityHandler implements ReactActivityHandler {
  public DelayLoadAppHandler getDelayLoadAppHandler(
      ReactActivity activity, ReactNativeHost host) {
    return forReleaseActivity(activity, host.getUseDeveloperSupport());
  }

  public DelayLoadAppHandler getDelayLoadAppHandler(ReactActivity activity, ReactHost host) {
    boolean debuggable = (activity.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    return forReleaseActivity(activity, debuggable);
  }

  private DelayLoadAppHandler forReleaseActivity(ReactActivity activity, boolean developerSupport) {
    if (developerSupport || !BundleDropExpoConfiguration.INSTANCE.isEnabled(activity)) {
      return null;
    }
    return continuation -> BundleDropNativePaths.prepareStartup(activity, continuation);
  }
}
