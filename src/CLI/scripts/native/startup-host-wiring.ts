import {
  stripCommentsAndStrings,
  stripCommentsAndStringsWithSourceOffsets,
} from '../native-setup-contract';

const launchHooks = {
  ios: /\bBundleDropLocator\s*\.\s*prepareStartup\s*[(\{]|\[\s*BundleDropLocator\s+prepareStartupWithCompletion\s*:/,
  android: /\bBundleDropNativePaths\s*\.\s*(?:startStartupPreflight|prepareStartup)\s*\(/,
};

export function hasNativeStartupHook(source: string, platform: keyof typeof launchHooks): boolean {
  return launchHooks[platform].test(stripCommentsAndStrings(source));
}

function matchingDelimiter(code: string, opening: number, open: string, close: string): number {
  let depth = 1;
  for (let index = opening + 1; index < code.length; index += 1) {
    if (code[index] === open) depth += 1;
    if (code[index] === close && --depth === 0) return index;
  }
  return -1;
}

function addSwiftImport(source: string, name = 'BundleDrop'): string {
  if (new RegExp(`^[ \\t]*(?:(?:internal|public)\\s+)?import\\s+${name}\\s*$`, 'm').test(source)) {
    return source;
  }
  return source.replace(
    /^([ \t]*(?:(?:internal|public)\s+)?import\s+\w+[^\r\n]*)(\r?\n)/m,
    `$1$2import ${name}$2`,
  );
}

function applySourceEdit(
  source: string,
  start: number,
  end: number,
  lines: string[],
): string {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const replacement = lines.join(newline);
  return source.slice(0, start) + replacement + source.slice(end);
}

export function wireAndroidStartup(source: string, language: 'kt' | 'java'): string {
  const { code, sourceOffsets } = stripCommentsAndStringsWithSourceOffsets(source);
  const activity = /\bclass\s+MainActivity\s*(?:extends\s+ReactActivity|:\s*ReactActivity\s*\(\s*\))\s*\{/.exec(code);
  if (!activity || launchHooks.android.test(code)) return source;

  const activityOpen = activity.index + activity[0].length - 1;
  const activityClose = matchingDelimiter(code, activityOpen, '{', '}');
  if (activityClose < 0) return source;
  const body = code.slice(activityOpen + 1, activityClose);
  const onCreate = /\b(?:override\s+fun|void)\s+onCreate\s*\([^(){}]*\)\s*\{/.exec(body);
  const suffix = language === 'java' ? ';' : '';
  const guard = (indent: string) => [
    `${indent}if (!BuildConfig.DEBUG) {`,
    `${indent}  com.bundledrop.BundleDropNativePaths.startStartupPreflight(this)${suffix}`,
    `${indent}}`,
  ];

  if (!onCreate) {
    const start = sourceOffsets[activityOpen] + 1;
    const signature = language === 'kt'
      ? ['  override fun onCreate(savedInstanceState: android.os.Bundle?) {']
      : ['  @Override', '  protected void onCreate(android.os.Bundle savedInstanceState) {'];
    return applySourceEdit(source, start, start, [
      '',
      ...signature,
      ...guard('    '),
      `    super.onCreate(savedInstanceState)${suffix}`,
      '  }',
      '',
    ]);
  }

  const methodOpen = activityOpen + onCreate.index + onCreate[0].length;
  const methodClose = matchingDelimiter(code, methodOpen, '{', '}');
  const methodBody = code.slice(methodOpen + 1, methodClose);
  const superCalls = [...methodBody.matchAll(/^([ \t]*)super\.onCreate\s*\(/gm)];
  if (superCalls.length !== 1) return source;
  const [call] = superCalls;
  const preceding = methodBody.slice(0, call.index);
  const nesting = [...preceding].reduce((depth, character) => {
    if (character === '{') return depth + 1;
    if (character === '}') return depth - 1;
    return depth;
  }, 0);
  if (nesting !== 0) return source;
  const start = sourceOffsets[methodOpen + 1 + call.index];
  return applySourceEdit(source, start, start, [...guard(call[1]), '']);
}

function wireSwiftFactoryStart(source: string, code: string, offsets: number[]): string {
  const starts = [...code.matchAll(/^([ \t]*)(factory|reactNativeFactory\??)\.startReactNative\s*\(/gm)];
  if (starts.length !== 1) return source;

  const match = starts[0];
  const opening = match.index + match[0].length - 1;
  const closing = matchingDelimiter(code, opening, '(', ')');
  if (
    closing < 0 ||
    !/^\s*(?:#endif\s*)?(?:return\s+(?:true|super\.application\([^\n]+\))\s*)?\}/.test(code.slice(closing + 1))
  ) return source;

  const [, indent, factory] = match;
  const start = offsets[match.index];
  const end = offsets[closing] + 1;
  const call = source.slice(start, end).split(/\r?\n/);
  const closureType = factory.endsWith('?') ? ': () -> Void' : '';
  const scene = /\bfunc\s+scene\s*\([^{}]*\bwillConnectTo\b[^{}]*\)\s*\{/.exec(code);
  let startupScope = '';
  if (scene) {
    const sceneOpen = scene.index + scene[0].length - 1;
    const sceneClose = matchingDelimiter(code, sceneOpen, '{', '}');
    const hasSceneWindow = /\bwindow\s*=\s*UIWindow\s*\(\s*windowScene\s*:\s*windowScene\s*\)/.test(
      code.slice(sceneOpen + 1, match.index),
    );
    if (match.index > sceneOpen && match.index < sceneClose && hasSceneWindow) {
      startupScope = 'in: windowScene, ';
    }
  }
  return addSwiftImport(applySourceEdit(source, start, end, [
    `${indent}let startBundleDropReactNative${closureType} = { [self] in`,
    ...call.map(line => `  ${line}`),
    `${indent}}`,
    '#if DEBUG',
    `${indent}startBundleDropReactNative()`,
    '#else',
    `${indent}BundleDropLocator.prepareStartup(${startupScope}completion: startBundleDropReactNative)`,
    '#endif',
  ]));
}

function wireSwiftRctAppDelegate(source: string, code: string, offsets: number[]): string {
  if (!/\bclass\s+AppDelegate\s*:\s*RCTAppDelegate\b/.test(code)) return source;
  const returns = [...code.matchAll(/^([ \t]*)return (super\.application\(\w+,\s*didFinishLaunchingWithOptions:\s*\w+\))[ \t]*\r?$/gm)];
  if (returns.length !== 1) return source;

  const match = returns[0];
  const [, indent, launch] = match;
  const start = offsets[match.index];
  const end = offsets[match.index + match[0].trimEnd().length - 1] + 1;
  return addSwiftImport(applySourceEdit(source, start, end, [
    '#if DEBUG',
    `${indent}return ${launch}`,
    '#else',
    `${indent}var launchResult: Bool?`,
    `${indent}BundleDropLocator.prepareStartup {`,
    `${indent}  launchResult = ${launch}`,
    `${indent}}`,
    `${indent}return launchResult ?? true`,
    '#endif',
  ]));
}

function wireObjectiveCAppDelegate(source: string, code: string, offsets: number[]): string {
  if (!/@implementation\s+AppDelegate\b/.test(code)) return source;
  const returns = [...code.matchAll(/^([ \t]*)return (\[super application:\w+\s+didFinishLaunchingWithOptions:\w+\]);[ \t]*\r?$/gm)];
  if (returns.length !== 1) return source;

  const match = returns[0];
  const [, indent, launch] = match;
  const start = offsets[match.index];
  const end = offsets[match.index + match[0].trimEnd().length - 1] + 1;
  const updated = applySourceEdit(source, start, end, [
    '#if DEBUG',
    `${indent}return ${launch};`,
    '#else',
    `${indent}__block BOOL launchResult = YES;`,
    `${indent}[BundleDropLocator prepareStartupWithCompletion:^{`,
    `${indent}  launchResult = ${launch};`,
    `${indent}}];`,
    `${indent}return launchResult;`,
    '#endif',
  ]);
  return updated.includes('<BundleDrop/BundleDropLocator.h>') ? updated :
    updated.replace(/^(#import[^\r\n]+)(\r?\n)/m, '$1$2#import <BundleDrop/BundleDropLocator.h>$2');
}

/** Adds an async Release gate to stock bare and Expo app and scene launch sites. */
export function wireIosStartup(source: string, language: 'swift' | 'objc'): string {
  const { code, sourceOffsets } = stripCommentsAndStringsWithSourceOffsets(source);
  if (launchHooks.ios.test(code)) {
    return source;
  }
  if (language === 'objc') return wireObjectiveCAppDelegate(source, code, sourceOffsets);
  if (!/\bclass\s+(?:AppDelegate|SceneDelegate)\b/.test(code)) return source;
  const factory = wireSwiftFactoryStart(source, code, sourceOffsets);
  return factory === source ? wireSwiftRctAppDelegate(source, code, sourceOffsets) : factory;
}

/** The SDK 58 scene template starts React Native inside Expo's superclass. */
export function wireExpoIosSceneStartup(source: string): string {
  const { code, sourceOffsets } = stripCommentsAndStringsWithSourceOffsets(source);
  if (/\bwillConnectTo\b/.test(code)) return source;
  const declaration = /\bclass\s+SceneDelegate\s*:\s*ExpoAppSceneDelegate\s*\{/.exec(code);
  if (!declaration) return source;
  const start = sourceOffsets[declaration.index + declaration[0].length - 1] + 1;
  const updated = applySourceEdit(source, start, start, [
    '',
    '  override func scene(',
    '    _ scene: UIScene,',
    '    willConnectTo session: UISceneSession,',
    '    options connectionOptions: UIScene.ConnectionOptions',
    '  ) {',
    '#if DEBUG',
    '    super.scene(scene, willConnectTo: session, options: connectionOptions)',
    '#else',
    '    BundleDropLocator.prepareStartup(in: scene as? UIWindowScene) {',
    '      super.scene(scene, willConnectTo: session, options: connectionOptions)',
    '    }',
    '#endif',
    '  }',
    '',
  ]);
  return addSwiftImport(addSwiftImport(updated), 'UIKit');
}
