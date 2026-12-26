import { useEffect, useSyncExternalStore } from 'react';
import type { IntegrationSettings } from '../services/integrationSettings';

export function useIntegrationSettings<View extends object, Patch extends object>(
  visible: boolean, settings: IntegrationSettings<View, Patch>,
) {
  const { view, reading, saving, actionError, readError } = useSyncExternalStore(
    settings.subscribe, settings.getSnapshot, settings.getSnapshot,
  );
  useEffect(() => {
    if (!visible) return;
    let stop: (() => void) | undefined;
    const sync = () => {
      if (document.hidden) {
        stop?.();
        stop = undefined;
      } else {
        stop ??= settings.watch();
      }
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      stop?.();
    };
  }, [visible, settings]);

  const { change, setActionError, reload } = settings;
  return { view, reading, saving, error: actionError || readError, change, setActionError, reload };
}
