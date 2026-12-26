import { useEffect, useRef, useState } from "react";
import { useConfigPersistence, type UseConfigPersistenceOptions } from "../../hooks/useConfigPersistence";
import { useStableCallback } from "../../hooks/useStableCallback";
import { applyModelConfig } from "../../modelConfig";
import { setCompileModeHidden } from "../../services/displayPreferences";
import { readStorageJson, readStorageString, STORAGE_KEYS, writeStorageJson, writeStorageString } from "../../services/appStorage";
import { normalizeWorkspacePath, snapshotBelongsToWorkspace } from "../../services/workspaceConversations";
import { defaultConfig, normalizeMaxFeedback, normalizeMaxParallel, type Bootstrap, type Config, type ConversationModelConfig, type Snapshot, type WorkspaceDirectory } from "../../types";
import type { WorkspaceStore } from "../workspace/workspaceStore";

function normalized(config: Config): Config {
  const next = {
    ...config, repository: normalizeWorkspacePath(config.repository),
    feedbackEnabled: config.feedbackEnabled ?? true,
    maxFeedback: normalizeMaxFeedback(config.maxFeedback), maxParallel: normalizeMaxParallel(config.maxParallel),
  };
  // Older backends can send retired Run options in the bootstrap defaults.
  if ("isolateParallelNodes" in next) delete next.isolateParallelNodes;
  if ("strictWorkspaceIsolation" in next) delete next.strictWorkspaceIsolation;
  return next;
}

// A conversation without an override keeps the model composition it was
// created with, not whichever models the user last chose for new conversations.
function snapshotModelConfig(snapshot: Snapshot | null | undefined, repository: string): ConversationModelConfig | null {
  if (!snapshot?.runId || !snapshotBelongsToWorkspace(snapshot, repository)) return null;
  if (snapshot.modelConfig) return snapshot.modelConfig;
  const config = snapshot.config;
  if (!config) return null;
  const { model, thinkingLevel, roleModels } = config;
  return { model, thinkingLevel, roleModels };
}

export function useSettings(workspace: WorkspaceStore, stateRunId: string) {
  const [config, setConfig] = useState<Config>(() => {
    const saved = readStorageJson(STORAGE_KEYS.config);
    const initial = saved ? { ...defaultConfig, ...saved, model: "" } : { ...defaultConfig };
    if (workspace.getSnapshot().length) initial.repository = workspace.preferredProject()?.path ?? "";
    return normalized(initial);
  });
  const [defaultSettings, setDefaultSettings] = useState(config);
  const [repoInfo, setRepoInfo] = useState<WorkspaceDirectory | null>(null);
  const [envOverrides, setEnvOverrides] = useState<Record<string, string>>({});
  const [dataPath, setDataPath] = useState(() => normalizeWorkspacePath(readStorageString(STORAGE_KEYS.dataPath) || ""));
  const [isBootstrapReady, setIsBootstrapReady] = useState(false);
  const acceptedSettingsRef = useRef<Config | null>(null);
  const displayedRunIdRef = useRef(stateRunId);
  displayedRunIdRef.current = stateRunId;

  useEffect(() => {
    // Never let a provisional startup selection overwrite this preference.
    if (isBootstrapReady) writeStorageString(STORAGE_KEYS.lastWorkspace, normalizeWorkspacePath(config.repository));
  }, [config.repository, isBootstrapReady]);

  function restore(data: Bootstrap, repository: string, info: WorkspaceDirectory | null, acceptedAtStart: Config | null) {
    if (data.dataPath) {
      const path = normalizeWorkspacePath(data.dataPath);
      setDataPath(path);
      writeStorageString(STORAGE_KEYS.dataPath, path);
    }
    if (data.envOverrides) setEnvOverrides(data.envOverrides);
    setRepoInfo(info);
    // A settings save accepted while bootstrap was in flight wins over disk.
    const accepted = acceptedSettingsRef.current !== acceptedAtStart ? acceptedSettingsRef.current : null;
    const defaults = normalized(data.config);
    if (!accepted) {
      setDefaultSettings(defaults);
      setCompileModeHidden(data.hideCompileMode ?? false);
    }
    const next = normalized({ ...(accepted ?? defaults), repository });
    setConfig(next);
    setIsBootstrapReady(true);
    writeStorageJson(STORAGE_KEYS.config, next);
    return { accepted, next };
  }

  function bindDiscovered(info: WorkspaceDirectory, initial: Config) {
    const next = { ...(acceptedSettingsRef.current ?? initial), repository: info.path };
    setRepoInfo(info);
    setConfig(next);
    setDefaultSettings(previous => ({ ...previous, repository: info.path }));
    writeStorageJson(STORAGE_KEYS.config, next);
  }

  // Picker and deletion callbacks can outlive a settings save. Bind the new
  // path to the latest committed settings rather than the initiating render.
  const selectRepository = useStableCallback((repository: string, info: WorkspaceDirectory | null) => {
    const next = applyModelConfig({ ...config, repository }, defaultSettings);
    setConfig(next);
    setRepoInfo(info);
    if (!info) writeStorageJson(STORAGE_KEYS.config, next);
  });

  function selectConversation(snapshot?: Snapshot) {
    setConfig(previous => applyModelConfig(previous, snapshotModelConfig(snapshot, previous.repository) ?? defaultSettings));
  }

  return {
    config, setConfig, defaultSettings, setDefaultSettings, repoInfo, envOverrides, setEnvOverrides,
    dataPath, setDataPath, isBootstrapReady, setIsBootstrapReady, acceptedSettingsRef, displayedRunIdRef,
    stateRunId, restore, bindDiscovered, selectRepository, selectConversation, snapshotModelConfig,
  };
}

export type Settings = ReturnType<typeof useSettings>;

type SettingsInputs = Pick<UseConfigPersistenceOptions, "setModal" | "setError" | "setComposerSnapshot" |
  "foregroundGeneration" | "detachForeground" | "navigationPending">;

export function useSettingsActions(settings: Settings, inputs: SettingsInputs) {
  const [settingsFocus, setSettingsFocus] = useState<"updates" | null>(null);
  const { handleOpenSettings, handleCloseSettings, handleSaveConfig, saveComposerModels } = useConfigPersistence({
    ...settings, ...inputs,
  });
  const openSettings = useStableCallback(() => {
    setSettingsFocus(null);
    handleOpenSettings();
  });
  const openUpdateSettings = useStableCallback(() => {
    setSettingsFocus("updates");
    handleOpenSettings();
  });
  const closeSettings = useStableCallback(() => {
    setSettingsFocus(null);
    handleCloseSettings();
  });
  return { settingsFocus, openSettings, openUpdateSettings, closeSettings, handleSaveConfig, saveComposerModels };
}
