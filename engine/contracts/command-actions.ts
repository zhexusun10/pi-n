import manifest from './bundled-extensions.json' with { type: 'json' };

// These actions belong to the managed registrations. A matching spelling
// alone is useful only for an unavailable-command diagnostic or paste probe.
export type CommandAction = 'task' | 'speed' | 'alternateSpeed' | 'timeout' | 'jobs' | 'search' | 'refresh';
const defaults = new Map<string, CommandAction>();
for (const extension of Object.values(manifest.extensions)) {
  if ('actions' in extension) {
    for (const [name, action] of Object.entries(extension.actions)) defaults.set(name, action as CommandAction);
  }
}

export function defaultAction(name: string) {
  return defaults.get(name);
}

export function isSpeedAction(action?: CommandAction) {
  return action === 'speed' || action === 'alternateSpeed';
}
