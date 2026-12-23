# Native startup OTA contract

The app may declare `channel` and `startup: { waitMs, environment, policy, enabled, checkOnly }` in `bundle.drop.config.js`. Fresh configs use `channel: 'develop'` and `startup: { waitMs: 0 }`. JS uses `channel`, then legacy `defaultChannel`, then `develop` as its static default. For startup options, explicit `init()` values win in JS. An opted-in automatic native check needs an explicit environment and a supported policy. The baked startup options apply before JS. Persisted explicit disablement, native developer-support gates, and missing runtime identity take precedence.

## Build resource

The optional resource is `bundle-drop-startup-config.json` in the main iOS bundle and `bundle-drop/startup-config.json` in Android assets. Use the same shape on all build paths. The build reads the same project config and matching public trust lockfile as Metro. Keep runtime identity in its existing resource. The startup resource carries only the fields below, with a maximum encoded size of 64 KiB.

```json
{
  "schemaVersion": 1,
  "channel": "develop",
  "waitMs": 1500,
  "options": {
    "environment": "production",
    "policy": "on-next-launch",
    "enabled": true,
    "checkOnly": false
  },
  "serverUrl": "https://api.example.test",
  "project": { "slug": "playground" },
  "rollback": {
    "maxCrashCount": 3,
    "healthCheckMode": "auto",
    "healthyAfterSec": 0
  }
}
```

`project.apiKey` is optional and may contain the existing public project API key. `runtimeDelivery` is optional and carries the existing `RuntimeDeliveryConfig` wire shape. The native channel is nullable when there is no explicit baked value. An optional invalid resource disables preflight with a bounded diagnostic. The shared installer and post-JS resolve receive the effective project and runtime options from the bridge so they can also work with timer zero or an absent resource.

## Scope and recovery

- Persist the startup scope as one of absent, an explicit channel, or suspended. The null API argument now clears an explicit override to absent. The next cold launch uses the baked channel under the ordinary startup policy and wait, or follows ordinary unoverridden startup when there is no baked channel. Null leaves an absent or suspended scope unchanged. Older SDKs also saved suspended for null, and the stored state does not distinguish that history from suspension caused by conflicting init. Existing suspensions persist until an explicit channel is saved. Updating or clearing an explicit override atomically advances a durable, monotonically increasing scope revision. A repeat of the same scope is idempotent.
- Each resolve/stage operation captures the scope revision. A saved candidate binds binary identity, native runtime identity, channel, scope revision, decision generation where applicable, and target hash. Switches fence staged and in-flight work, including switching away and back. Session changes advance the fence without rewriting the saved override. Conflicting explicit init channels suspend the persisted launch scope.
- Complete an eligible on-time activation and the first recovery selection once, before opening the React host gate. Candidate verification, network, and disk work that verifies the full bundle happen away from the UI thread and outside the launch deadline lock. Late work writes pending metadata and leaves the running runtime alone. Validate pending records against scope and current local recovery eligibility before selecting a bundle offline. The recovery controller remains authoritative for runtime compatibility, revocation, quarantine and attempts.
- Track whether native owned the automatic startup check for the current React runtime. JS may hydrate state and reconcile existing receipts after boot. It must not repeat a check/transfer native owns, including when native finishes late. Manual operations still run on demand. Native preflight never triggers a React reload.

## JS bridge protocol 1

Bridge methods exchange JSON strings for structured arguments and structured replies (primitives and null stay primitives). This keeps the existing React Native module bridge available across supported bare and Expo versions.

| Member | Input | Result |
| --- | --- | --- |
| `nativeOtaProtocolVersion` | constant | `1` only when both resolve and stage are usable |
| `configureOtaSession` | `{ channelName, explicitChannel, enabled }` | `{ startupCheckOwned, startupChannel?, startupPending?, startupPhase?, startupLocalVerificationDeferred?, diagnostics? }` |
| `setStartupChannelOverride` | string or null | boolean indicating whether the persisted scope changed (older native builds return void) |
| `setOtaSessionChannel` | string | void |
| `resolveOtaUpdate` | `{ config, channelName, environment }` | `{ decision: UpdateCheckResponse \| null, scopeRevision, diagnostics: [] }` |
| `stageOtaUpdate` | `{ config, channelName, environment, policy, allowColdLaunch, scopeRevision?, decision? }` | `{ result: DownloadUpdateResult, diagnostics: [] }` |
| `getStagedOtaUpdate` | none | `{ bundlePath, info: BundleInfo } \| null` |
| `getOtaInstallId` | none | string |
| `activateStagedOtaUpdate` | hash | boolean |

`config` has the same server, project, delivery and rollback fields as the startup resource. Native obtains install ID, properties, current bundle metadata and recovery state from established local storage. The request may include the exact decision and revision returned by resolve. A previously resolved decision cannot be used after a scope change. Stage also accepts an explicit full bundle from the bundle-list API through its verified target decision. Use the same native installer and authorization rules as preflight. `activateStagedOtaUpdate` rechecks scope and eligibility before arming the recovery controller for explicit apply. The bridge may emit `BundleDropOtaProgress` with the existing checking, downloading and applying phases and status text. Preserve previously installed JS compatibility through the existing native bridge methods.

For an implicit JS channel, the native session may return its effective startup channel, including a saved override. Native keeps pending metadata separate from running metadata and the recovery pointer until activation. `allowColdLaunch` is false for manual downloads and true for eligible automatic and late preflight staging. A progress event may include `channelName` and `source` (`startup` or `bridge`).

If local verification misses the deadline, native can select the embedded bundle for this process and return `startupLocalVerificationDeferred`. JS leaves the saved recovery and install metadata in place for the next verified launch.

Install receipts remain reconciled by the existing JS reporting path after native selection. Active-install heartbeat ownership follows resolve and uses the existing deduplication contract. Native diagnostics use the existing runtime-delivery diagnostic names.

Private targeting uses the configured runtime API origin. A verified signed lane with `dynamicReason: private_targeting` can use edge evaluation when the project bootstrap enrolls its exact channel. The request carries the existing resolve identity and properties along with the verified generation. The same-origin route can return an install, no update, or rollback. A failed edge request uses the existing resolve fallback while the session and verified generation are current. The public manifest continues to carry the reason without the private rules.

When a manifest-backed check automatically falls back to `/ota/resolve`, native sends `scopedFallback` with `version: 1` and the configured `manifestAccessId`. If a signed release was selected, `exact` carries `generation`, `targetReleaseRef`, and `targetHash`. The origin must acknowledge a successful scoped decision with `scopedFallbackVersion: 1`. A scoped install uses a full ZIP and preserves the signed target and verification metadata when there was an exact selection. An authorization rejection keeps the eligible local bundle. A stale generation can use the existing bounded refresh. The native stage retains the observed lane generation, including the absence of one, so a subsequent signed decision can supersede an in-flight fallback. Checks without manifest configuration use the existing resolve wire contract.
