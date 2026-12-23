import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

import type { BundleDropProjectConfig } from '../../../loadConfig';
import { inspectProjectStartupOptions } from '../../../projectStartupOptions';
import { readRuntimeDeliveryBootstrap } from '../../../runtime-delivery/bootstrapConfig';
import { normalizeServerUrl } from '../../serverUrl';

const SCHEMA_VERSION = 1;
const MAX_RESOURCE_BYTES = 64 * 1024;
const INACTIVE_CONFIG = { schemaVersion: SCHEMA_VERSION, waitMs: 0 };

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim());
}

export function buildStartupResource(projectRoot: string): {
  content: string;
  warning?: string;
} {
  const inactive = (warning?: string) => ({
    content: `${JSON.stringify(INACTIVE_CONFIG)}\n`,
    warning,
  });
  const configPath = path.join(path.resolve(projectRoot), 'bundle.drop.config.js');
  if (!fs.existsSync(configPath)) return inactive();

  let config: Partial<BundleDropProjectConfig> | null;
  try {
    delete require.cache[require.resolve(configPath)];
    config = require(configPath);
  } catch {
    return inactive('Could not read bundle.drop.config.js.');
  }
  const { serverUrl, org, project, rollback } = config ?? {};
  if (!nonEmptyString(serverUrl) || !nonEmptyString(org?.slug) || !nonEmptyString(project?.slug)) {
    return inactive('bundle.drop.config.js needs serverUrl, org.slug, and project.slug.');
  }
  try {
    normalizeServerUrl(serverUrl);
  } catch {
    return inactive('serverUrl needs to be an HTTP or HTTPS URL without embedded credentials.');
  }

  const startup = inspectProjectStartupOptions(config);
  if (startup.warning && startup.waitMs === 0) return inactive(startup.warning);

  const maxCrashCount = rollback?.maxCrashCount ?? 3;
  const healthyAfterSec = rollback?.healthyAfterSec ?? 0;
  if (
    !Number.isSafeInteger(maxCrashCount) || maxCrashCount < 0 || maxCrashCount > 2_147_483_647 ||
    !Number.isFinite(healthyAfterSec) || healthyAfterSec < 0
  ) {
    return inactive('The startup rollback settings are out of range.');
  }

  let runtimeDelivery;
  try {
    runtimeDelivery = readRuntimeDeliveryBootstrap({
      projectRoot,
      expectedIdentity: { serverUrl, orgSlug: org.slug, projectSlug: project.slug },
    })?.runtimeDelivery;
  } catch {
    return inactive('Runtime delivery trust could not be validated. Run bundle-drop doctor.');
  }

  const content = `${JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    channel: startup.channel,
    waitMs: startup.waitMs,
    options: {
      environment: startup.environment,
      policy: startup.policy,
      enabled: startup.enabled,
      checkOnly: startup.checkOnly,
    },
    serverUrl,
    project: {
      slug: project.slug,
      ...(nonEmptyString(project.apiKey) ? { apiKey: project.apiKey } : {}),
    },
    rollback: {
      maxCrashCount,
      healthCheckMode: rollback?.healthCheckMode === 'manual' ? 'manual' : 'auto',
      healthyAfterSec,
    },
    ...(runtimeDelivery ? { runtimeDelivery } : {}),
  })}\n`;
  if (Buffer.byteLength(content) > MAX_RESOURCE_BYTES) {
    return inactive('The generated startup config exceeds 64 KiB.');
  }
  return { content, warning: startup.warning };
}

export function writeStartupResource(projectRoot: string, output: string): string | undefined {
  const { content, warning } = buildStartupResource(path.resolve(projectRoot));
  const target = path.resolve(output);
  if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === content) return warning;

  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx' });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return warning;
}

/* istanbul ignore next */
if (require.main === module) {
  try {
    const [projectRootFlag, projectRoot, outputFlag, output, ...extra] = process.argv.slice(2);
    if (projectRootFlag !== '--project-root' || !projectRoot || outputFlag !== '--output' || !output || extra.length) {
      throw new Error('Usage: write-startup-config --project-root <path> --output <path>');
    }
    const warning = writeStartupResource(projectRoot, output);
    if (warning) process.stderr.write(`Bundle Drop native preflight: ${warning}\n`);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
