import type { UpdatePolicy } from './types';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function normalizeProjectChannel(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null;
}

export function resolveProjectChannel(config: { channel?: unknown; defaultChannel?: unknown }): string {
  return normalizeProjectChannel(config.channel) ??
    normalizeProjectChannel(config.defaultChannel) ??
    'develop';
}

export function inspectProjectStartupOptions(config: unknown): {
  channel: string | null;
  waitMs: number;
  environment: string | null;
  policy: UpdatePolicy;
  enabled: boolean;
  checkOnly: boolean;
  warning?: string;
} {
  const project = isRecord(config) ? config : {};
  const channel = normalizeProjectChannel(project.channel);
  const startup = isRecord(project.startup) ? project.startup : {};
  const waitMs = startup.waitMs === undefined ? 0 : startup.waitMs;
  const { policy, enabled, checkOnly } = startup;
  const environment = typeof startup.environment === 'string'
    ? startup.environment.trim() || null
    : null;
  const validWait = typeof waitMs === 'number' && Number.isInteger(waitMs) &&
    waitMs >= 0 && waitMs <= 2_147_483_647;
  const validPolicy = policy === 'immediate' || policy === 'on-next-launch' || policy === 'manual';
  const invalid = (project.startup !== undefined && !isRecord(project.startup)) ||
    (project.channel !== undefined && !channel) ||
    !validWait ||
    (policy !== undefined && !validPolicy) ||
    (enabled !== undefined && typeof enabled !== 'boolean') ||
    (checkOnly !== undefined && typeof checkOnly !== 'boolean') ||
    (startup.environment !== undefined && !environment);
  const missingEnvironment = validWait && waitMs > 0 && enabled !== false &&
    (policy === 'immediate' || policy === 'on-next-launch') && !environment;

  return {
    channel,
    waitMs: invalid || missingEnvironment ? 0 : waitMs,
    environment,
    policy: validPolicy ? policy : 'manual',
    enabled: enabled !== false,
    checkOnly: checkOnly === true,
    ...(invalid ? { warning: 'Invalid Bundle Drop startup config. Native startup checks are disabled.' } :
      missingEnvironment ? { warning: 'Bundle Drop startup.environment is required for native startup checks.' } :
        {}),
  };
}
