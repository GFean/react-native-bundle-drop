import { listAndroidManifestFiles, maskXmlComments } from '../native-entrypoint-authority';
import { stripCommentsAndStrings } from '../native-setup-contract';
import { inspectProjectFile } from '../safe-file-transaction';

const launcherName = 'BundleDropStartupActivity';
const manifestPath = 'android/app/src/main/AndroidManifest.xml';
const stockActivityPath = /^android\/app\/src\/main\/(?:java|kotlin)\/[\w$/]+\/MainActivity\.(?:java|kt)$/;
const sourcePackagePattern = /(?:^|\n)\s*package\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\b/;
const unsafeMergePattern = /<!DOCTYPE|\b[A-Za-z_][\w.-]*:(?:node|replace|remove|selector)\s*=/;
const directFallbackPattern = /\bBundleDropNativePaths\s*\.\s*startStartupPreflight\s*\(/;
const asyncHookPattern = /\bBundleDropNativePaths\s*\.\s*prepareStartup\s*\(/;
const launcherTemplate = `package PACKAGE_NAME;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import com.bundledrop.BundleDropNativePaths;
import java.lang.ref.WeakReference;

/** Keeps the stock React Activity out of the task until Release bundle selection is ready. */
public final class BundleDropStartupActivity extends Activity {
  private boolean selectionReady;
  private boolean resumed;
  private boolean forwarded;

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    if (BuildConfig.DEBUG || !isLauncherIntent(getIntent())) {
      selectionReady = true;
      return;
    }

    WeakReference<BundleDropStartupActivity> activity = new WeakReference<>(this);
    BundleDropNativePaths.prepareStartup(getApplicationContext(), () -> {
      BundleDropStartupActivity current = activity.get();
      if (current != null) current.onSelectionReady();
    });
    if (!selectionReady) showLaunchPlaceholder();
  }

  @Override
  protected void onPostResume() {
    super.onPostResume();
    resumed = true;
    forwardWhenReady();
  }

  @Override
  protected void onPause() {
    resumed = false;
    super.onPause();
  }

  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    setIntent(intent);
  }

  private static boolean isLauncherIntent(Intent intent) {
    return intent != null && Intent.ACTION_MAIN.equals(intent.getAction())
        && intent.hasCategory(Intent.CATEGORY_LAUNCHER);
  }

  private void onSelectionReady() {
    selectionReady = true;
    forwardWhenReady();
  }

  private void forwardWhenReady() {
    if (!selectionReady || !resumed || forwarded || isFinishing() || isDestroyed()) return;

    forwarded = true;
    Intent incoming = getIntent();
    Intent target = incoming == null ? new Intent() : new Intent(incoming);
    // The selector is only used for resolution. The target here is always the stock app Activity.
    target.setSelector(null);
    target.setClass(this, MainActivity.class);
    startActivity(target);
    finish();
  }

  private void showLaunchPlaceholder() {
    FrameLayout placeholder = new FrameLayout(this);
    ImageView icon = new ImageView(this);
    icon.setImageDrawable(getApplicationInfo().loadIcon(getPackageManager()));
    icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    int size = Math.round(96 * getResources().getDisplayMetrics().density);
    placeholder.addView(icon, new FrameLayout.LayoutParams(size, size, Gravity.CENTER));
    setContentView(placeholder);
  }
}
`;

export type AndroidLauncherFileChange = {
  file: string;
  original: string | null;
  updated: string;
  reason: string;
};

type LauncherPlan = {
  kind: 'manual' | 'ready' | 'planned';
  changes: AndroidLauncherFileChange[];
};

function attribute(tag: string, name: string): string | undefined {
  const matches = [...tag.matchAll(new RegExp(`\\bandroid:${name}\\s*=\\s*(['"])([^'"]+)\\1`, 'g'))];
  return matches.length === 1 ? matches[0][2] : undefined;
}

function launcherFilter(body: string): RegExpExecArray | null {
  const filter = /^\s*(<intent-filter>([\s\S]*?)<\/intent-filter>)\s*$/.exec(body);
  if (!filter) return null;
  const element = /<(action|category)\s+android:name\s*=\s*(['"])([^'"]+)\2\s*\/\s*>/g;
  const labels = [...filter[2].matchAll(element)].map(([, kind, , value]) => `${kind}:${value}`);
  if (filter[2].replace(element, '').trim() ||
      labels.length !== 2 ||
      !labels.includes('action:android.intent.action.MAIN') ||
      !labels.includes('category:android.intent.category.LAUNCHER')) return null;
  return filter;
}

function updateStockManifest(
  manifest: string,
  packageName: string,
  sourceAlreadyGenerated: boolean,
): string | 'ready' | null {
  const code = maskXmlComments(manifest);
  if (unsafeMergePattern.test(code) || /<activity-alias\b/.test(code)) return null;
  const applications = [...code.matchAll(/<application\b[^<>]*>([\s\S]*?)<\/application>/g)];
  if (applications.length !== 1) return null;
  const application = applications[0][1];
  if ([...code.matchAll(/<activity\b/g)].length !== [...application.matchAll(/<activity\b/g)].length) return null;
  const activities = [...code.matchAll(/<activity\b([^<>]*?)(?<!\/)>([\s\S]*?)<\/activity>/g)];
  if ([...code.matchAll(/<activity\b/g)].length !== activities.length) return null;

  const main = activities.find(([, tag]) => {
    const name = attribute(tag, 'name');
    return name === '.MainActivity' || name === `${packageName}.MainActivity`;
  });
  if (!main || attribute(main[1], 'exported') !== 'true' ||
      attribute(main[1], 'launchMode') !== 'singleTask' ||
      /\bandroid:(?:permission|taskAffinity|allowTaskReparenting|documentLaunchMode|process|directBootAware)\s*=/.test(main[1])) return null;

  const front = activities.find(([, tag]) => attribute(tag, 'name') === `.${launcherName}`);
  if (front || sourceAlreadyGenerated) {
    if (
      front && sourceAlreadyGenerated && activities.length === 2 && !main[2].trim() &&
      attribute(front[1], 'exported') === 'true' && attribute(front[1], 'launchMode') === 'singleTop' &&
      launcherFilter(front[2])
    ) return 'ready';
    return null;
  }
  if (activities.length !== 1) return null;
  const filter = launcherFilter(main[2]);
  if (!filter) return null;

  const lineStart = code.lastIndexOf('\n', main.index - 1) + 1;
  const indent = code.slice(lineStart, main.index);
  if (!/^[\t ]*$/.test(indent)) return null;

  const bodyStart = main.index + main[0].indexOf('>') + 1;
  const filterStart = bodyStart + filter[0].indexOf(filter[1]);
  const filterEnd = filterStart + filter[1].length;
  const mainEnd = main.index + main[0].length;
  const presentation = [...manifest.slice(main.index, bodyStart).matchAll(
    /\bandroid:(?:label|icon|banner|logo)\s*=\s*(['"])[^'"]*\1/g,
  )];
  const newline = manifest.includes('\r\n') ? '\r\n' : '\n';
  const launcher = [
    '',
    `${indent}<activity`,
    `${indent}    android:name=".${launcherName}"`,
    `${indent}    android:exported="true"`,
    ...presentation.map(([value]) => `${indent}    ${value}`),
    `${indent}    android:launchMode="singleTop">`,
    `${indent}    ${manifest.slice(filterStart, filterEnd)}`,
    `${indent}</activity>`,
  ].join(newline);
  return manifest.slice(0, filterStart) + manifest.slice(filterEnd, mainEnd) +
    launcher + manifest.slice(mainEnd);
}

/** Local wiring applies only to the stock single-launcher RN app. Custom hosts keep their routing. */
export function planStockAndroidLauncher(
  projectRoot: string,
  activitySources: ReadonlyMap<string, string>,
): LauncherPlan {
  const manual: LauncherPlan = { kind: 'manual', changes: [] };
  const candidates = [...activitySources].filter(([file]) => stockActivityPath.test(file));
  if (candidates.length !== 1) return manual;
  const [activityPath, activitySource] = candidates[0];
  const activeSource = stripCommentsAndStrings(activitySource);
  const packageName = sourcePackagePattern.exec(activeSource)?.[1];
  if (!packageName || !/\bclass\s+MainActivity\s*(?:extends\s+ReactActivity\b|:\s*ReactActivity\s*\()/.test(activeSource)) {
    return manual;
  }
  const packagePath = packageName.replace(/\./g, '/');
  if (!activityPath.includes('/' + packagePath + '/MainActivity.')) return manual;
  if (asyncHookPattern.test(activeSource)) return { kind: 'ready', changes: [] };
  if (!directFallbackPattern.test(activeSource)) return manual;

  const manifests = listAndroidManifestFiles(projectRoot);
  const main = inspectProjectFile(projectRoot, manifestPath);
  if (!main.exists) return manual;
  for (const file of manifests) {
    if (file === manifestPath) continue;
    const overlay = maskXmlComments(inspectProjectFile(projectRoot, file).content);
    if (unsafeMergePattern.test(overlay) || /<(?:activity|activity-alias|intent-filter)\b/.test(overlay)) return manual;
  }

  const javaPath = `android/app/src/main/java/${packagePath}/${launcherName}.java`;
  const existing = inspectProjectFile(projectRoot, javaPath);
  const source = launcherTemplate.replace('PACKAGE_NAME', packageName);
  if (existing.exists && existing.content !== source) return manual;

  const manifest = updateStockManifest(main.content, packageName, existing.exists);
  if (manifest === 'ready') return { kind: 'ready', changes: [] };
  if (!manifest) return manual;

  return {
    kind: 'planned',
    changes: [
      {
        file: javaPath,
        original: null,
        updated: source,
        reason: 'Generate a native launcher that waits for Release OTA selection before creating React.',
      },
      {
        file: manifestPath,
        original: main.content,
        updated: manifest,
        reason: 'Route the stock app launcher through the native startup gate.',
      },
    ],
  };
}
