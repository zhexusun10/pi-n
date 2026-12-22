import { getTauriInvoke } from "./desktopPlatform";

export interface KeepAwakeStatus {
  enabled: boolean;
  active: boolean;
}

export async function getKeepAwakeStatus(): Promise<KeepAwakeStatus> {
  const invoke = getTauriInvoke();
  if (!invoke) throw new Error("Desktop IPC unavailable");
  const status = await invoke<KeepAwakeStatus>("keep_awake_status");
  if (typeof status?.enabled !== "boolean" || typeof status.active !== "boolean") {
    throw new Error("Invalid keep-awake status");
  }
  return status;
}

export async function setKeepAwake(enabled: boolean): Promise<KeepAwakeStatus> {
  const invoke = getTauriInvoke();
  if (!invoke) throw new Error("Desktop IPC unavailable");
  await invoke<void>("set_keep_awake", { enabled });
  // The native setter acquires the guard before persisting an enabled setting.
  return { enabled, active: enabled };
}
