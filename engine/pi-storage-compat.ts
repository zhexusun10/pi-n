// SDK file conventions shared by the CLI, ACP and provider probes. Path
// resolution and settings validation don't require a model or a session.
// Pi 1.11's write tool uses resolvePath directly for destination paths.
import type { SettingsManager } from '../pi/packages/coding-agent/src/index.ts';
export { resolvePath as resolveToCwd, normalizePath, pathsEqual } from '../pi/packages/coding-agent/src/utils/paths.ts';

export function assertCurrentPiSettings(settings: unknown) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
  if (['queueMode', 'websockets', 'apiKeys', 'showCacheMissNotices'].some(key => Object.hasOwn(settings, key)) ||
      ('skills' in settings && settings.skills !== null && typeof settings.skills === 'object' && !Array.isArray(settings.skills)) ||
      ('retry' in settings && settings.retry && typeof settings.retry === 'object' && Object.hasOwn(settings.retry, 'maxDelayMs'))) {
    throw new Error('Unsupported Pi settings format; update settings explicitly before using Pi^n');
  }
}

type SettingsStorage = Parameters<typeof SettingsManager.fromStorage>[0];

// Pi re-reads and migrates settings on every save, including a device ID write.
// Check the bytes under its lock for each Pi^n owner, leaving SDK callers alone.
export function guardPiSettingsStorage(storage: SettingsStorage, selectingSession = false): SettingsStorage {
  return {
    withLock(scope, apply) {
      storage.withLock(scope, current => {
        // Before Pi chooses the session cwd its startup manager reads the
        // project's sessionDir even without trust. Leave that lookup to Pi.
        // Validate the original bytes before returning any write to storage.
        const next = apply(current);
        const lookup = selectingSession && scope === 'project' && next === undefined;
        if (current && !lookup) assertCurrentPiSettings(JSON.parse(current.replace(/^\uFEFF/, '')));
        return next;
      });
    },
  };
}
