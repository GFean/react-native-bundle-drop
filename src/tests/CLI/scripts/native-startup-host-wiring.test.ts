import {
  hasNativeStartupHook,
  wireAndroidStartup,
  wireExpoIosSceneStartup,
  wireIosStartup,
} from '../../../CLI/scripts/native/startup-host-wiring';
import { hasBareIosStartupIntegration } from '../../../CLI/scripts/native-setup-contract';

const swiftFactoryTemplate = `import UIKit
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider
import BundleDrop

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
  var window: UIWindow?
  var reactNativeDelegate: ReactNativeDelegate?
  var reactNativeFactory: RCTReactNativeFactory?

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let delegate = ReactNativeDelegate()
    let factory = RCTReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()
    reactNativeDelegate = delegate
    reactNativeFactory = factory
    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(
      withModuleName: "fixture (nested)",
      in: window,
      launchOptions: launchOptions
    )
    return true
  }
}

class ReactNativeDelegate: RCTDefaultReactNativeFactoryDelegate {
  override func sourceURL(for bridge: RCTBridge) -> URL? {
    self.bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    return RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
#else
    return BundleDropLocator.bundleURL() ?? Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}
`;

describe('local startup template wiring', () => {
  it('counts executable startup hooks and ignores comments and strings', () => {
    expect(hasNativeStartupHook('// BundleDropLocator.prepareStartup {}', 'ios')).toBe(false);
    expect(hasNativeStartupHook('// BundleDropNativePaths.prepareStartup(this, task)', 'android')).toBe(false);
    expect(hasNativeStartupHook('let source = "BundleDropLocator.prepareStartup {}"', 'ios')).toBe(false);
    expect(hasNativeStartupHook('BundleDropNativePaths.prepareStartup(this, task)', 'android')).toBe(true);
    expect(hasNativeStartupHook('BundleDropLocator.prepareStartup {}', 'ios')).toBe(true);
  });

  it('gates Apple factory root creation once without breaking the existing startup check', () => {
    const file = 'ios/Example/AppDelegate.swift';
    expect(hasBareIosStartupIntegration(file, swiftFactoryTemplate)).toBe(true);
    const updated = wireIosStartup(swiftFactoryTemplate, 'swift');
    expect(updated).toContain('BundleDropLocator.prepareStartup(completion: startBundleDropReactNative)');
    expect(updated.match(/factory\.startReactNative/g)).toHaveLength(1);
    expect(updated).toContain('withModuleName: "fixture (nested)"');
    expect(hasBareIosStartupIntegration(file, updated)).toBe(true);
    expect(wireIosStartup(updated, 'swift')).toBe(updated);
    const withoutReleaseGate = updated.replace(
      'BundleDropLocator.prepareStartup(completion: startBundleDropReactNative)',
      'startBundleDropReactNative()',
    );
    expect(hasBareIosStartupIntegration(file, withoutReleaseGate)).toBe(false);
    const elsewhereInCallback = updated.replace(
      /^      \)$/m,
      '$&\n      someOtherStartupEffect()',
    );
    expect(hasBareIosStartupIntegration(file, elsewhereInCallback)).toBe(false);
  });

  it('adds the Expo scene override while preserving the owned superclass lifecycle', () => {
    const source = 'internal import Expo\n\n@objc(SceneDelegate)\nclass SceneDelegate: ExpoAppSceneDelegate {\n}\n';
    const updated = wireExpoIosSceneStartup(source);
    expect(updated).toContain('import UIKit');
    expect(updated).toContain('import BundleDrop');
    expect(updated).toContain('BundleDropLocator.prepareStartup(in: scene as? UIWindowScene) {\n');
    expect(updated).toContain('super.scene(scene, willConnectTo: session, options: connectionOptions)');
    expect(wireExpoIosSceneStartup(updated)).toBe(updated);
    expect(wireExpoIosSceneStartup('class SceneDelegate: CustomDelegate {}')).toBe('class SceneDelegate: CustomDelegate {}');
  });

  it('starts the Android preflight from the foreground Release Activity before React', () => {
    const source = `class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    setTheme(R.style.AppTheme)
    if (isTaskRoot) {
      initializeForegroundState()
    }
    super.onCreate(savedInstanceState)
  }
}`;
    const updated = wireAndroidStartup(source, 'kt');
    expect(updated).toContain('if (!BuildConfig.DEBUG)');
    expect(updated.indexOf('startStartupPreflight(this)')).toBeLessThan(updated.indexOf('super.onCreate'));
    expect(updated.indexOf('startStartupPreflight(this)')).toBeGreaterThan(updated.indexOf('setTheme'));
    expect(wireAndroidStartup(updated, 'kt')).toBe(updated);
  });

  it('wires a Java Activity and preserves the release-only branch and line endings', () => {
    const source = [
      'public class MainActivity extends ReactActivity {',
      '  public String getMainComponentName() { return "Fixture"; }',
      '}',
    ].join('\r\n');
    const updated = wireAndroidStartup(source, 'java');
    expect(updated).toContain('    if (!BuildConfig.DEBUG) {\r\n' +
      '      com.bundledrop.BundleDropNativePaths.startStartupPreflight(this);\r\n    }');
    expect(updated.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('adds onCreate to a Kotlin template that uses the stock Activity superclass', () => {
    const source = 'class MainActivity: ReactActivity() {\n  override fun getMainComponentName() = "fixture"\n}';
    const updated = wireAndroidStartup(source, 'kt');
    expect(updated).toContain('override fun onCreate(savedInstanceState: android.os.Bundle?)');
    expect(updated).toContain('super.onCreate(savedInstanceState)');
    expect(updated).toContain('override fun getMainComponentName() = "fixture"');
  });

  it('preserves unrecognized activities and leaves conditional superclass launch to custom setup', () => {
    const arbitrary = 'class MainActivity: CustomActivity() {}';
    expect(wireAndroidStartup(arbitrary, 'kt')).toBe(arbitrary);
    const unbalanced = 'class MainActivity: ReactActivity() {';
    expect(wireAndroidStartup(unbalanced, 'kt')).toBe(unbalanced);
    const custom = `class MainActivity: ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    if (customPredicate()) {
      super.onCreate(savedInstanceState)
    }
  }
}`;
    expect(wireAndroidStartup(custom, 'kt')).toBe(custom);
    const missingSuper = custom.replace('super.onCreate(savedInstanceState)', 'startCustomActivity()');
    expect(wireAndroidStartup(missingSuper, 'kt')).toBe(missingSuper);
  });

  it('supports older Swift RCTAppDelegate with synchronous launch result preservation', () => {
    const source = `import React
class AppDelegate: RCTAppDelegate {
  override func application(_ app: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
    return super.application(app, didFinishLaunchingWithOptions: launchOptions)
  }
}
`;
    const updated = wireIosStartup(source, 'swift');
    expect(updated).toContain('import BundleDrop');
    expect(updated).toContain('BundleDropLocator.prepareStartup {\n');
    expect(updated).toContain('var launchResult: Bool?');
    expect(updated).toContain('launchResult = super.application(app, didFinishLaunchingWithOptions: launchOptions)');
    expect(updated).toContain('return launchResult ?? true');

    const custom = source.replace('return super.application(app, didFinishLaunchingWithOptions: launchOptions)', 'return customLaunch()');
    expect(wireIosStartup(custom, 'swift')).toBe(custom);
    expect(wireIosStartup('class MyApplication {}', 'swift')).toBe('class MyApplication {}');
  });

  it('supports older Objective-C RCTAppDelegate and keeps its synchronous launch result', () => {
    const source = `#import "AppDelegate.h"
@implementation AppDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions
{
  return [super application:application didFinishLaunchingWithOptions:launchOptions];
}
@end
`;
    const updated = wireIosStartup(source, 'objc');
    expect(updated).toContain('#import <BundleDrop/BundleDropLocator.h>');
    expect(updated).toContain('[BundleDropLocator prepareStartupWithCompletion:^{');
    expect(updated).toContain('__block BOOL launchResult = YES;');
    expect(updated).toContain('return launchResult;');
    expect(wireIosStartup(updated, 'objc')).toBe(updated);
    expect(wireIosStartup(source.replace('AppDelegate\n', 'OtherDelegate\n'), 'objc')).not.toContain('prepareStartup');
    const custom = source.replace('return [super application:application didFinishLaunchingWithOptions:launchOptions];', 'return YES;');
    expect(wireIosStartup(custom, 'objc')).toBe(custom);
    const imported = source.replace('@implementation', '#import <BundleDrop/BundleDropLocator.h>\n@implementation');
    expect(wireIosStartup(imported, 'objc').match(/BundleDropLocator\.h/g)).toHaveLength(1);
  });

  it('passes the scene to the Release gate for a stock bare scene delegate', () => {
    const source = `import UIKit
class SceneDelegate: RCTDefaultReactNativeFactoryDelegate, UIWindowSceneDelegate {
  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    dependencyProvider = RCTAppDependencyProvider()
    reactNativeFactory = RCTReactNativeFactory(delegate: self)
    window = UIWindow(windowScene: windowScene)
#if DEBUG
    reactNativeFactory?.devMenuConfiguration = makeDevMenuConfiguration()
#endif
    reactNativeFactory?.startReactNative(
      withModuleName: "Fixture",
      in: window,
      connectionOptions: connectionOptions)
  }
  override func bundleURL() -> URL? {
    return BundleDropLocator.bundleURL() ?? Bundle.main.url(forResource: "main", withExtension: "jsbundle")
  }
}
`;
    const updated = wireIosStartup(source, 'swift');
    expect(updated).toContain('let startBundleDropReactNative: () -> Void = { [self] in');
    expect(updated).toContain('reactNativeFactory?.devMenuConfiguration = makeDevMenuConfiguration()');
    expect(updated).toContain('BundleDropLocator.prepareStartup(in: windowScene, completion: startBundleDropReactNative)');
    const file = 'ios/Fixture/SceneDelegate.swift';
    expect(hasBareIosStartupIntegration(file, updated)).toBe(true);
  });

  it('leaves post-start host customization alone for manual review', () => {
    const customized = swiftFactoryTemplate.replace('    return true', '    configureAppAfterStart()\n    return true');
    expect(wireIosStartup(customized, 'swift')).toBe(customized);
    const unbalanced = swiftFactoryTemplate.replace('launchOptions: launchOptions\n    )', 'launchOptions: launchOptions');
    expect(wireIosStartup(unbalanced, 'swift')).toBe(unbalanced);
  });
});
