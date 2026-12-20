import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AnimatePresence } from "motion/react";
import { Zap } from "lucide-react";
import { t } from "../../i18n";
import { BoundedLruCache } from "../../lib/BoundedLruCache";
import {
  normalizeModelThinkingLevels,
  providerIdForModel,
  roleModelConfig,
  updateRoleModelConfig,
} from "../../modelConfig";
import { isTransientReadError } from "../../services/apiClient";
import { ComposerModels } from "../../services/composerCommands";
import { piExtensions, type FastMode } from "../../services/piExtensions";
import { providerAuth } from "../../services/providerAuth";
import type { ModelRole, PlanMode, RoleModelConfig, ThinkingLevel } from "../../types";
import ComposerModelMenu from "./ComposerModelMenu";
import "./composer-model-selector.css";

interface ComposerModelSelectorProps {
  runId?: string;
  node?: string;
  nodeSessionId?: string;
  extensionDraftKey?: string;
  extensionDraftId?: string;
  fastRevision: number;
  onToggleFast?: (enabled: boolean) => void;
  isWorking?: boolean;
  planMode?: PlanMode;
  conversationModel?: boolean;
  isMerger?: boolean;
  compact?: boolean;
  disabled?: boolean;
  onOpenScopedModels?: () => void;
  onError?: (message: string) => void;
  onNoticeClear?: () => void;
  onPendingVerificationChange?: (pending: boolean) => void;
}

// Page-local paint hints only. A remounted toggle must verify its own scope
// before a click can turn the last known mode into a command.
const fastModeHints = new BoundedLruCache<string, FastMode>(() => 1, 64);

function useFastMode(eligible: boolean, {
  fastRevision, isWorking, runId, nodeSessionId: sessionId, extensionDraftKey, extensionDraftId: draftId,
}: ComposerModelSelectorProps) {
  // A quick A → B → A needs a new verification even if B never replied.
  const selectionRevision = piExtensions.getSelectionRevision();
  const target = useMemo(() => {
    if (!eligible) return null;
    const scope = JSON.stringify([runId, sessionId, extensionDraftKey, selectionRevision]);
    // Until a draft is allocated, Direct and Compile read the same Fast
    // default. Share only the paint hint; each scope still verifies it.
    const key = !runId && !sessionId && !draftId
      ? JSON.stringify(["default", selectionRevision])
      : JSON.stringify([scope, draftId]);
    return { scope, key, draftId, hint: fastModeHints.get(key) };
  }, [eligible, runId, sessionId, extensionDraftKey, selectionRevision, draftId]);
  const [status, setStatus] = useState<{
    target: NonNullable<typeof target>; mode: FastMode | null; revision: number;
  } | null>(null);
  // A promoted draft writes its choice on the first provider request, after
  // run_started. Reconcile once when a composer opened mid-turn goes idle.
  const [openedWorking, setOpenedWorking] = useState(isWorking);
  useEffect(() => {
    if (openedWorking && !isWorking) setOpenedWorking(false);
  }, [openedWorking, isWorking]);
  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    let retry: number | undefined;
    const verify = (attempt = 0) => {
      void piExtensions.fastStatus(runId, sessionId, draftId, controller.signal).then(({ mode }) => {
        if (controller.signal.aborted) return;
        if (mode === null) fastModeHints.delete(target.key);
        else if (mode === "fast" || mode === "ultra" || mode === "off") fastModeHints.set(target.key, mode);
        else return;
        setStatus({ target, mode, revision: fastRevision });
      }, error => {
        // A failed read is not a disabled extension. Keep the read-only preview
        // until this conversation's status can be verified.
        if (controller.signal.aborted || !isTransientReadError(error) || attempt >= 2) return;
        retry = window.setTimeout(() => verify(attempt + 1), 250 * 2 ** attempt);
      });
    };
    verify();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [target, fastRevision, runId, sessionId, draftId, openedWorking]);

  if (!target) return null;
  if (status?.target === target) return status.mode ? status : null;
  // The first click allocates a draft ID. Keep the existing button under the
  // pointer during that handoff, but never reuse a different draft's choice.
  const allocatingDraft = draftId && status?.target.scope === target.scope && !status.target.draftId;
  const mode = target.hint ?? (allocatingDraft ? status.mode : null);
  return mode ? { mode, revision: null } : null;
}

export function ComposerModelSelector(props: ComposerModelSelectorProps) {
  const {
    runId,
    node,
    planMode,
    conversationModel,
    isMerger = false,
    compact = false,
    disabled = false,
    onOpenScopedModels,
    onError,
    onNoticeClear,
    onPendingVerificationChange,
  } = props;
  const context = useContext(ComposerModels);
  const catalog = useSyncExternalStore(
    providerAuth.subscribeCatalog,
    providerAuth.getComposerCatalog,
    () => null,
  );
  const menuId = useId();

  const role: ModelRole = node || (planMode ?? context?.snapshot.planType) === "serial" ? "nodeAgent" : "planner";
  const modelNode = conversationModel || isMerger ? undefined : node;
  const isProvisionalRun = Boolean(runId && runId.startsWith("pending-"));
  const effectiveDisabled = disabled || isProvisionalRun || isMerger;

  const baseConfig = useMemo(() => {
    if (!context) return undefined;
    if (modelNode && context.snapshot.nodes[modelNode]?.modelOverride && context.snapshot.nodes[modelNode]?.modelConfig) {
      return updateRoleModelConfig(context.config, role, context.snapshot.nodes[modelNode].modelConfig!);
    }
    return context.config;
  }, [context, modelNode, role]);

  const normalizedConfig = useMemo(
    () => (baseConfig ? normalizeModelThinkingLevels(baseConfig, catalog ?? undefined) : undefined),
    [baseConfig, catalog],
  );

  const envOverrides = context?.envOverrides ?? {};
  const authoritativeSettings = useMemo(() => {
    if (!normalizedConfig) return { model: "", thinkingLevel: "low" as ThinkingLevel };
    const resolved = roleModelConfig(normalizedConfig, role, envOverrides);
    if (isMerger) {
      return {
        model: envOverrides.merger?.trim() || resolved.model,
        thinkingLevel: (envOverrides.mergerThinking?.trim() as ThinkingLevel | undefined) || resolved.thinkingLevel,
      };
    }
    return resolved;
  }, [normalizedConfig, role, envOverrides, isMerger]);

  const scopeKey = JSON.stringify([runId, modelNode, role, isMerger]);
  const scopeIdentityRef = useRef(scopeKey);
  scopeIdentityRef.current = scopeKey;
  // A background catalog can change capability normalization without changing
  // the user's saved settings. Don't cancel a pending pick on that update.
  const savedSettings = baseConfig && roleModelConfig(baseConfig, role, envOverrides);
  const settingsKey = JSON.stringify([
    savedSettings?.model,
    savedSettings?.thinkingLevel,
    envOverrides[role],
    envOverrides[`${role}Thinking`],
  ]);
  const settingsIdentityRef = useRef(settingsKey);
  settingsIdentityRef.current = settingsKey;

  const [open, setOpen] = useState(false);
  const [pointerFocus, setPointerFocus] = useState(false);
  const [optimistic, setOptimistic] = useState<{
    scope: string; settings: Required<RoleModelConfig>; pendingVerification: boolean;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const toggledOnPress = useRef(false);
  const mountedRef = useRef(true);
  const saveGenerationRef = useRef(0);

  const preview = optimistic?.scope === scopeKey ? optimistic : null;
  const settings = preview?.settings ?? authoritativeSettings;
  const pendingVerification = preview?.pendingVerification ?? false;

  useLayoutEffect(() => {
    if (!pendingVerification) return;
    onPendingVerificationChange?.(true);
    return () => onPendingVerificationChange?.(false);
  }, [pendingVerification, onPendingVerificationChange]);

  const currentCatalogModel = useMemo(
    () => catalog?.models.find(item => `${item.provider}/${item.id}` === settings.model),
    [catalog, settings.model],
  );
  const providerId = currentCatalogModel?.provider ?? providerIdForModel(settings.model, catalog?.providers ?? []);
  const fast = useFastMode(
    !!props.onToggleFast && !isMerger && !isProvisionalRun && (providerId === "openai" || providerId === "openai-codex"),
    props,
  );
  const isCurrentHidden = Boolean(
    settings.model && (
      catalog?.hiddenModels?.includes(settings.model) ||
      Boolean(currentCatalogModel?.hidden)
    ),
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus && triggerRef.current?.isConnected) {
      triggerRef.current.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    saveGenerationRef.current += 1;
    setOptimistic(null);
    setOpen(false);
  }, [scopeKey]);

  useEffect(() => {
    if (effectiveDisabled && open) {
      setOpen(false);
    }
  }, [effectiveDisabled, open]);

  if (!context) return null;

  const toggleMenu = () => {
    if (effectiveDisabled) return;
    if (open) {
      closeMenu();
    } else {
      onNoticeClear?.();
      setOpen(true);
    }
  };

  const displayName = (() => {
    if (currentCatalogModel) return currentCatalogModel.name || currentCatalogModel.id;
    if (settings.model) {
      if (providerId && settings.model.startsWith(`${providerId}/`)) {
        return settings.model.slice(providerId.length + 1) || settings.model;
      }
      return settings.model;
    }
    return t("选择模型");
  })();

  const currentLevels = currentCatalogModel?.thinkingLevels ?? [];
  const showThinkingBadge = Boolean(settings.model) && (
    currentLevels.length > 1 ||
    (currentLevels.length === 1
      ? currentLevels[0] !== "off"
      : Boolean(settings.thinkingLevel && settings.thinkingLevel !== "off"))
  );

  const otherMode = !runId && !node && planMode && showThinkingBadge && normalizedConfig
    ? roleModelConfig(normalizedConfig, role === "planner" ? "nodeAgent" : "planner", envOverrides)
    : undefined;

  const triggerAriaLabel = settings.model
    ? t(
        "选择模型与思维等级：{0}",
        `${displayName}${showThinkingBadge ? ` (${settings.thinkingLevel})` : ""}`,
      )
    : t("选择模型与思维等级");

  const picker = (
    <div
      className="prompt-box-model-picker"
      // React capture also covers the portaled menus, including keyboard use after a mouse open.
      onPointerDownCapture={() => setPointerFocus(true)}
      onKeyDownCapture={() => setPointerFocus(false)}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`prompt-box-model-trigger${!settings.model ? " is-placeholder" : ""}`}
        data-testid="composer-model-selector"
        data-model-role={role}
        data-model-node={modelNode || undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-busy={pendingVerification || undefined}
        title={pendingVerification ? t("正在确认模型选择…") : undefined}
        aria-controls={open ? menuId : undefined}
        aria-label={triggerAriaLabel}
        disabled={effectiveDisabled}
        onPointerDown={event => {
          // Mouse menus open on press. Touch waits for a click so a scroll won't open the picker.
          toggledOnPress.current = event.pointerType === "mouse" && event.button === 0 && !event.ctrlKey;
          if (!toggledOnPress.current) return;
          event.preventDefault(); // Don't move focus back from the menu to the trigger.
          event.stopPropagation();
          toggleMenu();
        }}
        onClick={event => {
          event.stopPropagation();
          if (event.detail === 0 || !toggledOnPress.current) toggleMenu();
          toggledOnPress.current = false;
        }}
        onKeyDown={(event) => {
          if (effectiveDisabled) return;
          if (!open && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
            event.preventDefault();
            event.stopPropagation();
            toggleMenu();
          }
        }}
      >
        <span className="prompt-box-model-trigger-name">{displayName}</span>
        {showThinkingBadge && (
          <>
            <span className="prompt-box-model-trigger-sep" aria-hidden="true">·</span>
            <span
              className="prompt-box-model-trigger-level"
              data-other-level={otherMode?.model === settings.model ? otherMode.thinkingLevel : undefined}
            >{settings.thinkingLevel}</span>
          </>
        )}
      </button>

      <AnimatePresence>
        {open && (
          <ComposerModelMenu
            triggerRef={triggerRef}
            pointerFocus={pointerFocus}
            menuId={menuId}
            catalog={catalog}
            role={role}
            runId={runId}
            modelNode={modelNode}
            isMerger={isMerger}
            baseConfig={baseConfig}
            currentModel={settings.model}
            currentDisplayName={displayName}
            currentThinkingLevel={settings.thinkingLevel}
            currentModelThinkingLevels={currentLevels}
            isCurrentHidden={isCurrentHidden}
            compact={compact}
            scopeKey={scopeKey}
            settingsKey={settingsKey}
            scopeIdentityRef={scopeIdentityRef}
            settingsIdentityRef={settingsIdentityRef}
            selectorMountedRef={mountedRef}
            saveGenerationRef={saveGenerationRef}
            pendingVerification={pendingVerification}
            onOptimisticChange={(next, pending = false) => setOptimistic(next
              ? { scope: scopeKey, settings: next, pendingVerification: pending } : null)}
            onError={onError}
            onNoticeClear={onNoticeClear}
            onClose={closeMenu}
            onOpenScopedModels={onOpenScopedModels}
          />
        )}
      </AnimatePresence>
    </div>
  );

  const fastEnabled = !!fast && fast.mode !== "off";
  return <div className="prompt-box-model-controls">
    {fast && (
      <button
        type="button"
        className="prompt-box-icon-btn prompt-box-fast-toggle"
        data-testid="composer-fast-toggle"
        data-fast-preview={fast.revision === null || undefined}
        aria-label={fast.mode === "ultra" ? "Ultra Fast" : "Fast"}
        aria-pressed={fastEnabled}
        aria-description={fast.mode === "off" ? t("开启 Fast") : fast.mode === "ultra" ? t("关闭 Ultra Fast") : t("关闭 Fast")}
        disabled={effectiveDisabled || pendingVerification || fast.revision !== props.fastRevision}
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          event.stopPropagation();
          props.onToggleFast?.(!fastEnabled);
        }}
      >
        <Zap size={12} strokeWidth={1.8} fill={fastEnabled ? "currentColor" : "none"} aria-hidden="true" />
      </button>
    )}
    {picker}
  </div>;
}
