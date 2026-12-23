# Set up native cold-start OTA

Build a Release binary with the matching Bundle Drop SDK installed. The native installer also serves apps that use a zero startup wait. A JS and native SDK mismatch leaves OTA unavailable for that runtime.

Set `channel` in `bundle.drop.config.js` to authorize startup on a channel before JavaScript loads. The default wait is zero. To enable the cold-start check, set an app environment and use an automatic policy.

```js
module.exports = {
  // Keep your existing server, organization, project and runtime config.
  channel: 'develop',
  startup: {
    waitMs: 1500,
    environment: 'production',
    policy: 'on-next-launch',
  },
};
```

Keep the public `.bundle-drop/runtime-delivery.lock.json` in source control. The build hooks generate an optional startup resource alongside the separately generated runtime identity. The SDK validates trust against the configured project. Changes to the baked scope require a native rebuild. Use `npx bundle-drop doctor` to diagnose invalid options, conflicting channel fields, and missing startup hooks.

If your EAS app uses `.easignore`, include the public runtime-delivery lockfile in the build archive. Metro and the native resource writer both read it when the app is built.

An explicit `channelName` passed to `BundleDrop.init()` controls the JS session. To persist a channel across cold launches, await `BundleDrop.setStartupChannelOverride('beta')`. Pass `null` to clear that override. The next cold launch uses the configured native channel and its usual policy and `waitMs`. Without a configured native channel, startup follows the ordinary unoverridden behavior. With no saved override, `null` leaves startup unchanged, including any suspension from a conflicting explicit `init()`. `BundleDrop.setChannel('beta')` only changes the running session.

## Expo

Keep the Bundle Drop config plugin in the evaluated Expo config and regenerate native directories when they are committed. On Android, the adapter holds React startup through Expo's Activity delay handler. On iOS, the plugin adds a preflight hook to supported `AppDelegate` and Expo SDK 58 scene templates. If a custom native entry point owns React startup, apply the corresponding hook below to that entry point. In an Expo scene lifecycle setup, the scene delegate registered under `UIApplicationSceneManifest` owns the window and starts React Native from `scene(_:willConnectTo:options:)`.

## Bare Android

Run `npx bundle-drop init` for the stock React Native launcher. Setup adds a native `BundleDropStartupActivity` and moves the launcher entry to it. The startup Activity waits for Release bundle selection before forwarding the original launch intent to `MainActivity`. Debug launches go straight through the startup Activity, and a zero timer starts no native network check. The existing `MainActivity` remains available for explicit entry. Rebuild the app after applying the manifest changes.

If your manifest has deep-link filters, activity aliases, or variant launcher rules, keep those routes and wire the gate into the entry point your app owns. Call `BundleDropNativePaths.prepareStartup(context, runnable)` in the foreground before the first Release React host or bundle-loader access. The runnable runs on the main thread. Start the existing React root with its original launch arguments when the entry point is resumed, and abandon callbacks for a destroyed entry point. Keep Activity superclass lifecycle calls synchronous. If your `ReactActivity` initializes React in `super.onCreate()`, use a separate startup Activity or another app-owned entry point before it.

For direct `MainActivity` entry without that asynchronous gate, register the bounded fallback in your foreground `MainActivity.onCreate()` immediately before its existing `super.onCreate()` call. Keep your debug or development-support predicate if it differs from `BuildConfig.DEBUG`.

```kotlin
if (!BuildConfig.DEBUG) {
  com.bundledrop.BundleDropNativePaths.startStartupPreflight(this)
}
```

At the first Release bundle selection, keep using `BundleDropNativePaths.getDownloadedBundlePath(context)` with the embedded bundle as fallback, or `BundleDropModule.resolveJSBundleFile(context, fallback)`. A direct UI-thread loader waits at most 2,000 milliseconds of the remaining configured window. Use the asynchronous entry point for the full configured budget.

## iOS custom host

Call `BundleDropLocator.prepareStartup` in your Release entry point before the first React root starts. Keep the normal debug branch for Metro and the existing `BundleDropLocator.bundleURL()` and embedded-bundle fallback in your Release bundle URL delegate. Expo's Bundle Drop delegate handler provides Release bundle selection.

```swift
import BundleDrop

// Inside the application delegate, create and retain the factory as usual.
// Use the same module name, window and launch options as the existing call.
let startReactRoot = { [self] in
  factory.startReactNative(withModuleName: "App", in: window, launchOptions: launchOptions)
}
#if DEBUG
startReactRoot()
#else
BundleDropLocator.prepareStartup(completion: startReactRoot)
#endif
```

In a scene delegate, pass the actual window scene using `BundleDropLocator.prepareStartup(in: windowScene, completion: startReactRoot)`. On a custom Expo scene delegate that subclasses `ExpoAppSceneDelegate`, call the existing `super.scene(scene, willConnectTo: session, options: connectionOptions)` inside the Release completion. Keep the original callback arguments so Expo can forward cold-start links. If an older SDK uses Expo's built-in scene delegate directly, point the app's scene manifest at the custom subclass and add it to the app target.

On older bare `RCTAppDelegate` hosts, the superclass launch call starts React Native. For Release, call it inside the completion. Preserve its synchronous return when the gate completes inline and return `true` immediately when the gate defers. The Objective-C selector is `[BundleDropLocator prepareStartupWithCompletion:^{ ... }]`, declared in `<BundleDrop/BundleDropLocator.h>`.
