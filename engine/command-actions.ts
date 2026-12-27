import type { LoadExtensionsResult } from './pi-compat.ts';
import { declarations } from './extension-manifest.mjs';
import type { CommandAction } from './contracts/command-actions.ts';

type Source = { piNAction?: CommandAction };

function managedAction(path: string, name: string): CommandAction | undefined {
  if (path === '<inline:pi-n-composer-commands>' && name === 'reload') return 'refresh';
  const owner = declarations.find(item => path === (item.factory ? `<inline:${item.name}>` : item.path));
  if (owner?.actions && Object.hasOwn(owner.actions, name)) return owner.actions[name];
}

// Pi copies command.sourceInfo into get_commands after resolving invocation
// names. Attach the hint to that registration only, never to the extension's
// shared source object. This keeps Pi's own conflict names opaque.
export function bindCommandActions(loaded: LoadExtensionsResult) {
  for (const extension of loaded.extensions) {
    for (const command of extension.commands.values()) {
      const source = command.sourceInfo as typeof command.sourceInfo & Source;
      const action = managedAction(extension.path, command.name);
      if (action || source.piNAction) {
        command.sourceInfo = { ...source, piNAction: action } as typeof command.sourceInfo;
      }
    }
  }
}

export function isTaskRegistration(command: { name: string; sourceInfo: { path: string } }) {
  return managedAction(command.sourceInfo.path, command.name) === 'task';
}

export function commandAction(command: { sourceInfo?: unknown }): CommandAction | undefined {
  return (command.sourceInfo as Source | undefined)?.piNAction;
}
