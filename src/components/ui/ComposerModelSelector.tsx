import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, useIsPresent } from "motion/react";
import { Loader2, Zap } from "lucide-react";
import { t } from "../../i18n";
import { BoundedLruCache } from "../../lib/BoundedLruCache";
import {
  defaultRoleThinkingLevel,
  providerIdForModel,
  resolveModelThinkingLevel,
  roleModelConfig,
  updateRoleModelConfig,
} from "../../modelConfig";
import { isTransientReadError } from "../../services/apiErrors";
import { ComposerModels } from "../../features/conversation/composerModels";
import { WorkbenchSessionContext } from "../../hooks/useWorkbenchSession";
import { piExtensions, type FastMode } from "../../services/piExtensions";
import { providerAuth } from "../../services/providerAuth";
import type { ModelRole, PlanMode, RoleModelConfig } from "../../types";
import type { ComposerModelMenuProps } from "./ComposerModelMenu";
import { lazySurface } from "./lazySurface";
import "./composer-model-selector.css";

// Keep the first press interactive while the optional picker downloads. Only
// the mounted surface receives the result; resolution never toggles the selector.
function MenuStatus({
  menuRef, triggerRef, pendingFocusKey, menuId, compact, pointerFocus, onClose, retry,
}: ComposerModelMenuProps & { retry?: () => void }) {
  const present = useIsPresent();
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const card = menuRef.current;
    if (!present || !trigger || !card) return;
    if (trigger.closest("[inert]")) return onClose();
    pendingFocusKey.current = null;
    const { top, right, bottom } = trigger.getBoundingClientRect();
    card.style.left = `${Math.max(8, right - card.offsetWidth)}px`;
    card.style.top = `${top >= card.offsetHeight + 16 ? top - card.offsetHeight - 8 : bottom + 8}px`;
    (card.querySelector("button") ?? card).focus({ preventScroll: true });
  }, [present, triggerRef, menuRef, pendingFocusKey, retry, onClose]);

  return present && createPortal(
    <div ref={menuRef} id={menuId} role="menu" tabIndex={-1} aria-busy={!retry} aria-label={t("选择模型")}
      className={`composer-model-menu${compact ? " is-compact" : ""}`} data-testid="composer-model-menu"
      data-pointer-focus={pointerFocus || undefined} onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (retry || !["ArrowDown", "ArrowUp", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        pendingFocusKey.current = event.key;
      }}
      onBlur={event => {
        // A touch may focus the trigger before its click toggles the menu.
        const next = event.relatedTarget;
        if (next && next !== triggerRef.current && !event.currentTarget.contains(next)) onClose();
      }}>
      <div className="composer-model-empty" role="status" aria-label={retry ? undefined : t("正在加载可用模型…")}>
        {retry ? <>
          {t("模型列表加载失败，请重试。")}
          <button type="button" className="composer-model-empty-action" onClick={retry}>{t("重试")}</button>
        </> : <Loader2 className="spin" size={14} aria-hidden="true" />}
      </div>
    </div>, document.body,
  );
}

const ComposerModelMenu = lazySurface("ComposerModelMenu", () => import("./ComposerModelMenu"),
  (props, retry) => <MenuStatus {...props} retry={retry} />,
  props => <MenuStatus {...props} />,
);

interface ComposerModelSelectorProps {
  runId?: string;
  node?: string;
  nodeSessionId?: string;
  sessionScope?: string;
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
  fastRevision, isWorking, runId, nodeSessionId: sessionId, sessionScope,
}: ComposerModelSelectorProps) {
  const home = useContext(WorkbenchSessionContext);
  const workbench = home?.ref, workbenchSessionId = home?.id, report = home?.scope.report;
  // A quick A → B → A needs a new verification even if B never replied.
  const selectionRevision = piExtensions.getSelectionRevision();
  const target = useMemo(() => {
    if (!eligible) return null;
    const scope = JSON.stringify([runId, sessionId, sessionScope, selectionRevision]);
    // Until a session is selected, Direct and Compile read the same Fast
    // default. Share only the paint hint; each scope still verifies it.
    const key = !runId && !sessionId && !workbench
      ? JSON.stringify(["default", selectionRevision])
      : JSON.stringify([scope, workbench]);
    return { scope, key, workbench, hint: fastModeHints.get(key) };
  }, [eligible, runId, sessionId, sessionScope, selectionRevision, workbench]);
  const [status, setStatus] = useState<{
    target: NonNullable<typeof target>; mode: FastMode | null; revision: number;
  } | null>(null);
  // A promoted Home writes its choice on the first provider request, after
  // run_started. Reconcile once when a composer opened mid-turn goes idle.
  const [openedWorking, setOpenedWorking] = useState(isWorking);
  useEffect(() => {
    if (openedWorking && !isWorking) setOpenedWorking(false);
  }, [openedWorking, isWorking]);
  useEffect(() => {
    if (!target || (workbenchSessionId && !workbench)) return;
    const controller = new AbortController();
    let retry: number | undefined;
    const verify = (attempt = 0) => {
      void piExtensions.fastStatus(runId, sessionId, workbench, controller.signal).then(({ mode }) => {
        if (controller.signal.aborted) return;
        if (mode === null) fastModeHints.delete(target.key);
        else if (mode === "fast" || mode === "ultra" || mode === "off") fastModeHints.set(target.key, mode);
        else return;
        setStatus({ target, mode, revision: fastRevision });
      }, error => {
        // A failed read is not a disabled extension. Keep the read-only preview
        // until this conversation's status can be verified.
        if (controller.signal.aborted) return;
        if (workbench) report?.(error, workbench);
        if (!isTransientReadError(error) || attempt >= 2) return;
        retry = window.setTimeout(() => verify(attempt + 1), 250 * 2 ** attempt);
      });
    };
    verify();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [target, fastRevision, runId, sessionId, workbench, workbenchSessionId, report, openedWorking]);

  if (!target) return null;
  if (status?.target === target) return status.mode ? status : null;
  // The initial selection binds a Home. Keep the existing button under the
  // pointer during that handoff, but never reuse a different session's choice.
  const selecting = workbench && status?.target.scope === target.scope && !status.target.workbench;
  const sameHome = workbenchSessionId && status?.target.workbench?.workbenchSessionId === workbenchSessionId;
  // Changing thinking level rotates the binding, not the Home's Fast choice.
  // Prefer the last verified mode over the default hint even between bindings.
  if (sameHome && status.target.scope === target.scope) {
    return status.mode ? { mode: status.mode, revision: null } : null;
  }
  // Keep a neutral, disabled bolt during a role change. Never display a
  // different role's override as the newly selected role's preference.
  const mode = target.hint ?? (selecting ? status.mode : sameHome && status.mode ? "off" : null);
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

  const role: ModelRole = isMerger || node || (planMode ?? context?.snapshot.planType) === "serial" ? "nodeAgent" : "planner";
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

  const envOverrides = context?.envOverrides ?? {};
  const savedSettings = baseConfig ? roleModelConfig(baseConfig, isMerger ? "merger" : role, envOverrides)
    : { model: "", thinkingLevel: defaultRoleThinkingLevel(role) };

  const scopeKey = JSON.stringify([runId, modelNode, role, isMerger]);
  const scopeIdentityRef = useRef(scopeKey);
  scopeIdentityRef.current = scopeKey;
  // A background catalog can change capability normalization without changing
  // the user's saved settings. Don't cancel a pending pick on that update.
  const settingsKey = JSON.stringify([
    savedSettings.model,
    savedSettings.thinkingLevel,
    envOverrides[role],
    envOverrides[`${role}Thinking`],
  ]);
  const settingsIdentityRef = useRef(settingsKey);
  settingsIdentityRef.current = settingsKey;

  const present = useIsPresent();
  // Different drafts can share the same model save scope. A pending menu
  // belongs to the view that opened it, not the next consumer of that scope.
  const menuScope = JSON.stringify([scopeKey, props.sessionScope, props.nodeSessionId]);
  const [openScope, setOpenScope] = useState<string | null>(null);
  // The portaled menu isn't inside the retained workbench's inert subtree.
  // End its lifetime at navigation start, even without an outside pointer.
  const canOpen = present && !effectiveDisabled && !!context && !context.navigationPending;
  const open = canOpen && openScope === menuScope;
  const [pointerFocus, setPointerFocus] = useState(false);
  const [optimistic, setOptimistic] = useState<{
    scope: string; settings: Required<RoleModelConfig>; pendingVerification: boolean;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const pendingFocusKey = useRef<string | null>(null);
  const toggledOnPress = useRef(false);
  const mountedRef = useRef(true);
  const saveGenerationRef = useRef(0);

  const preview = optimistic?.scope === scopeKey ? optimistic : null;
  const requested = preview?.settings ?? savedSettings;
  const pendingVerification = preview?.pendingVerification ?? false;

  useLayoutEffect(() => {
    if (!pendingVerification) return;
    onPendingVerificationChange?.(true);
    return () => onPendingVerificationChange?.(false);
  }, [pendingVerification, onPendingVerificationChange]);

  const currentCatalogModel = useMemo(
    () => catalog?.models.find(item => `${item.provider}/${item.id}` === requested.model),
    [catalog, requested.model],
  );
  // Clamp only after resolving the effective model, including environment overrides.
  const settings = {
    model: requested.model,
    thinkingLevel: resolveModelThinkingLevel(role, requested.thinkingLevel, currentCatalogModel),
  };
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
    setOpenScope(null);
    if (restoreFocus && triggerRef.current?.isConnected) {
      triggerRef.current.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    saveGenerationRef.current += 1;
    setOptimistic(null);
  }, [scopeKey]);

  // The status card and loaded menus share one dismissal lifetime, including
  // outside presses on controls which prevent the browser's default focus move.
  useLayoutEffect(() => {
    if (!open) {
      pendingFocusKey.current = null;
      setOpenScope(null);
      return;
    }
    const outside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && (triggerRef.current?.contains(target) ||
          menuRef.current?.contains(target) || submenuRef.current?.contains(target))) return;
      closeMenu();
    };
    const resize = () => closeMenu();
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("contextmenu", outside, true);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("contextmenu", outside, true);
      window.removeEventListener("resize", resize);
    };
  }, [open, closeMenu]);

  if (!context) return null;

  const toggleMenu = () => {
    if (!canOpen) return;
    if (open) {
      closeMenu();
    } else {
      onNoticeClear?.();
      setOpenScope(menuScope);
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

  const otherRole = role === "planner" ? "nodeAgent" : "planner";
  const otherMode = !runId && !node && planMode && showThinkingBadge && baseConfig
    ? roleModelConfig(baseConfig, otherRole, envOverrides)
    : undefined;
  const otherLevel = otherMode?.model === settings.model
    ? resolveModelThinkingLevel(otherRole, otherMode.thinkingLevel, currentCatalogModel) : undefined;

  const triggerAriaLabel = settings.model
    ? t(
        "选择模型与思维等级：{0}",
        `${displayName}${showThinkingBadge ? ` (${settings.thinkingLevel})` : ""}`,
      )
    : t("选择模型与思维等级");

  const fastEnabled = !!fast && fast.mode !== "off";
  return (
    <div
      className="prompt-box-model-picker"
      // React capture also covers the portaled menus, including keyboard use after a mouse open.
      onPointerDownCapture={() => setPointerFocus(true)}
      onKeyDownCapture={() => setPointerFocus(false)}
      onKeyDown={event => {
        if (!open || (event.key !== "Escape" && event.key !== "Tab")) return;
        if (event.key === "Escape") event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }}
    >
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
          <Zap size={12} aria-hidden="true" />
        </button>
      )}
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
          <span
            className="prompt-box-model-trigger-level"
            data-other-level={otherLevel}
          >{settings.thinkingLevel}</span>
        )}
      </button>

      <AnimatePresence key={menuScope}>
        {open && (
          <ComposerModelMenu
            triggerRef={triggerRef}
            menuRef={menuRef}
            submenuRef={submenuRef}
            pendingFocusKey={pendingFocusKey}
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
}
