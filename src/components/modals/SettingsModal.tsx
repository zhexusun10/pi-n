import { t, localizeError, languagePreference, restartFrontendWithLanguage, type LanguagePreference } from "../../i18n";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useId } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import {
  RotateCcw,
  Terminal,
  TerminalSquare,
  Paperclip,
  Radio,
  Check,
  X,
  GitBranch,
  SlidersHorizontal,
  RefreshCw,
  Wallpaper,
  Monitor,
  Sun,
  Moon,
  AlertTriangle,
  Info,
  KeyRound,
  Puzzle,
  Plug,
  Power,
  ArrowUpCircle,
  HardDrive,
  Plus,
  Upload,
  Pencil,
  Image as ImageIcon,
  Code2,
} from "lucide-react";
import { Config, MAX_MAX_FEEDBACK, MAX_MAX_PARALLEL, MIN_MAX_FEEDBACK, MIN_MAX_PARALLEL, normalizeMaxFeedback, normalizeMaxParallel } from "../../types";
import { normalizeModelThinkingLevels } from "../../modelConfig";
import { providerAuth, type ProviderCatalog } from "../../services/providerAuth";
import { ProviderSettings } from "../ProviderSettings";
import { RoleModelSettings } from "../RoleModelSettings";
import { HarnessSettings } from "../HarnessSettings";
import { AcpIntegrationSettings } from "../AcpSettings";
import { ExtensionSettings } from "../ExtensionSettings";
import { AutostartSettings } from "../AutostartSettings";
import { UpdateSettings } from "../UpdateSettings";
import { StorageSettings } from "../StorageSettings";
import {
  autoExpandCotEnabled, setAutoExpandCot, useCompileModeHidden,
  currentUsageVisibility, setUsageVisibility,
  currentComposerButtons, setComposerButtons, currentStreamingBehavior, setStreamingBehavior,
  currentLandingBackground, setLandingBackground,
  currentCustomLandingBackground, setCustomLandingBackground,
  type CustomCodeLanguage, type CustomLandingBackground,
  currentThemePreference, setThemePreference, useDarkMode,
  currentAccentColor, setAccentColor,
  currentCustomAccentHex, setCustomAccentHex,
  currentCustomAccentSecondaryHex, setCustomAccentSecondaryHex,
  DEFAULT_CUSTOM_ACCENT_HEX, darkAccentRgbTriplet, deriveSecondaryAccentHex, normalizeHexColor,
  completionNotificationsEnabled, setCompletionNotifications, completionNotificationSoundEnabled, setCompletionNotificationSound,
} from "../../services/displayPreferences";
import {
  backgroundSandbox,
  buildCustomCodeBackgroundDocument,
  CustomBackgroundError,
  detectCustomCodeLanguage,
  MAX_CUSTOM_CODE_BYTES,
  MAX_CUSTOM_IMAGE_RAW_BYTES,
  parseCustomBackgroundFile,
} from "../../services/customBackground";
import { readDesktopDrop, subscribeDesktopDrop } from "../../services/desktopDrop";
import { useStableCallback } from "../../hooks/useStableCallback";
import { GlslShaderCanvas } from "../ui/GlslShaderCanvas";
import { SettingsSelect } from "../ui/SettingsSelect";
import {
  getNotificationPermissionStatus,
  openDesktopNotificationSettings,
  prepareBrowserNotifications,
  requestBrowserNotificationPermission,
  type NotificationPermissionState,
} from "../../services/completionNotifications";
import { isTauriDesktop } from "../../services/desktopPlatform";
import { LazyConfirmModal } from "./lazyDialogs";
import { dialogVeilMotion, largeDialogMotion } from "./dialogMotion";
import { useDialogFocus } from "../../hooks/useDialogFocus";

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  config: Config;
  dataPath: string;
  envOverrides?: Record<string, string>;
  conversationScoped?: boolean;
  directConversation?: boolean;
  focusUpdate?: boolean;
  onSaveConfig: (config: Config, hideCompileMode?: boolean) => void | Promise<boolean>;
}

let cachedDesktopNotificationPermission: NotificationPermissionState | null = null;

type SettingsSectionId =
  | "provider-settings-title"
  | "role-model-settings-title"
  | "extension-settings-title"
  | "harness-settings-title"
  | "execution-planning-settings-title"
  | "ui-settings-title"
  | "autostart-settings-title"
  | "integrations-settings-title"
  | "update-settings-title"
  | "storage-settings-title";

// Keep scroll-driven selection local: re-rendering the dialog rewrites every
// controlled input in the scrolling pane each time a heading crosses the top.
function SettingsNav({ sectionsRef, saving, focusUpdate }: {
  sectionsRef: React.RefObject<HTMLDivElement | null>;
  saving: boolean;
  focusUpdate: boolean;
}) {
  const reduceMotion = useReducedMotion();
  const isPresent = useIsPresent();
  const navRef = useRef<HTMLElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const activeButtonRef = useRef<HTMLButtonElement>(null);
  const pinnedSection = useRef<ResizeObserver | null>(null);
  const initialSection = focusUpdate ? "update-settings-title" : "provider-settings-title";
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);

  const releaseSelection = useCallback(() => {
    pinnedSection.current?.disconnect();
    pinnedSection.current = null;
  }, []);

  const pinSection = useCallback((sectionId: SettingsSectionId, behavior: ScrollBehavior) => {
    const scroller = sectionsRef.current;
    const target = scroller?.querySelector<HTMLElement>(`:scope > section[aria-labelledby="${sectionId}"]`);
    if (!scroller || !target) return;
    releaseSelection();

    // Earlier sections (notably Integrations) can expand as they enter view.
    // Only retarget when the destination changes, so the observer's initial
    // notification doesn't interrupt a smooth scroll.
    const destination = () => Math.min(scroller.scrollHeight - scroller.clientHeight,
      target.offsetTop - parseFloat(getComputedStyle(scroller).paddingTop));
    let top = destination();
    const observer = new ResizeObserver(() => {
      const next = destination();
      if (next === top) return;
      top = next;
      scroller.scrollTo({ top, behavior: "instant" });
    });
    observer.observe(scroller);
    for (const section of scroller.children) observer.observe(section);
    pinnedSection.current = observer;
    setActiveSection(sectionId);
    scroller.scrollTo({ top, behavior });
  }, [sectionsRef, releaseSelection]);

  useEffect(() => {
    if (!isPresent) return;
    if (initialSection === "update-settings-title") pinSection(initialSection, "instant");
    else setActiveSection(initialSection);
    return releaseSelection;
  }, [isPresent, initialSection, pinSection, releaseSelection]);

  useEffect(() => {
    const scroller = sectionsRef.current;
    if (!scroller) return;
    let rafId = 0;
    const syncActiveSection = () => {
      rafId = 0;
      if (pinnedSection.current) return;
      const sections = scroller.querySelectorAll<HTMLElement>(":scope > section[aria-labelledby]");
      if (!sections.length) return;
      let current = sections[0];
      if (scroller.scrollHeight > scroller.clientHeight + 8 &&
          scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 16) {
        current = sections[sections.length - 1];
      } else {
        const cutoff = scroller.getBoundingClientRect().top + 64;
        for (const section of sections) {
          if (section.getBoundingClientRect().top > cutoff) break;
          current = section;
        }
      }
      setActiveSection(current.getAttribute("aria-labelledby") as SettingsSectionId);
    };
    const onScroll = () => {
      if (!pinnedSection.current && !rafId) rafId = requestAnimationFrame(syncActiveSection);
    };
    const interactions = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
    scroller.addEventListener("scroll", onScroll, { passive: true });
    for (const event of interactions) scroller.addEventListener(event, releaseSelection, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      for (const event of interactions) scroller.removeEventListener(event, releaseSelection);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [sectionsRef, releaseSelection]);

  const positionIndicator = useCallback((immediate: boolean) => {
    const pill = indicatorRef.current;
    const button = activeButtonRef.current;
    if (!pill || !button) return;
    pill.classList.toggle("is-animated", !immediate && !reduceMotion && !!pill.style.transform);
    pill.style.width = `${button.offsetWidth}px`;
    pill.style.height = `${button.offsetHeight}px`;
    pill.style.transform = `translate3d(${button.offsetLeft}px, ${button.offsetTop}px, 0)`;
    pill.style.opacity = "1";
  }, [reduceMotion]);

  useLayoutEffect(() => {
    positionIndicator(false);
  }, [activeSection, positionIndicator]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => positionIndicator(true));
    observer.observe(nav);
    return () => observer.disconnect();
  }, [positionIndicator]);

  const jumpToSection = (sectionId: SettingsSectionId, button: HTMLButtonElement) => {
    pinSection(sectionId, reduceMotion ? "instant" : "smooth");
    const nav = navRef.current;
    if (nav && (nav.scrollWidth > nav.clientWidth || nav.scrollHeight > nav.clientHeight)) {
      button.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };

  const navItems: Array<{
    id: SettingsSectionId;
    label: string;
    icon: React.ReactNode;
    group: "workspace" | "system";
  }> = [
    { id: "provider-settings-title", label: "Provider", icon: <KeyRound size={14} aria-hidden="true" />, group: "workspace" },
    { id: "role-model-settings-title", label: t("模型"), icon: <Terminal size={14} aria-hidden="true" />, group: "workspace" },
    { id: "extension-settings-title", label: t("扩展"), icon: <Puzzle size={14} aria-hidden="true" />, group: "workspace" },
    { id: "harness-settings-title", label: "Harness", icon: <SlidersHorizontal size={14} aria-hidden="true" />, group: "workspace" },
    { id: "execution-planning-settings-title", label: "Compile", icon: <GitBranch size={14} aria-hidden="true" />, group: "workspace" },
    { id: "ui-settings-title", label: "UI", icon: <Wallpaper size={14} aria-hidden="true" />, group: "system" },
    { id: "autostart-settings-title", label: t("桌面"), icon: <Power size={14} aria-hidden="true" />, group: "system" },
    { id: "integrations-settings-title", label: t("集成"), icon: <Plug size={14} aria-hidden="true" />, group: "system" },
    { id: "update-settings-title", label: t("更新"), icon: <ArrowUpCircle size={14} aria-hidden="true" />, group: "system" },
    { id: "storage-settings-title", label: t("存储"), icon: <HardDrive size={14} aria-hidden="true" />, group: "system" },
  ];

  return (
    <nav className="settings-nav" ref={navRef} aria-label={t("设置导航")}>
      <span ref={indicatorRef} className="settings-nav-active-pill" aria-hidden="true" />
      {navItems.map((item, index) => {
        const isFirstSystem = item.group === "system" && navItems[index - 1]?.group === "workspace";
        const active = activeSection === item.id;
        return (
          <React.Fragment key={item.id}>
            {isFirstSystem && <div className="settings-nav-divider" aria-hidden="true" />}
            <button
              ref={active ? activeButtonRef : undefined}
              type="button"
              className={`settings-nav-item${active ? " is-active" : ""}`}
              aria-current={active ? "location" : undefined}
              disabled={saving}
              onClick={event => jumpToSection(item.id, event.currentTarget)}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          </React.Fragment>
        );
      })}
    </nav>
  );
}

export const SettingsModal: React.FC<SettingsModalProps> = React.memo(({
  isOpen,
  onClose,
  config,
  dataPath,
  envOverrides,
  conversationScoped = false,
  directConversation = false,
  focusUpdate = false,
  onSaveConfig,
}) => {
  const reduceMotion = useReducedMotion();
  const titleId = useId();
  const [draftConfig, setDraftConfig] = useState(() => ({ ...config }));
  const [autoApprove, setAutoApprove] = useState(config.autoApprove ?? true);
  const [postTaskReview, setPostTaskReview] = useState(config.postTaskReview ?? true);
  const [isolatedWorkspacesEnabled, setIsolatedWorkspacesEnabled] = useState(config.isolatedWorkspacesEnabled ?? false);
  const [maxParallelInput, setMaxParallelInput] = useState(() => String(normalizeMaxParallel(config.maxParallel)));
  const [maxFeedbackInput, setMaxFeedbackInput] = useState(() => String(normalizeMaxFeedback(config.maxFeedback)));
  const [feedbackEnabled, setFeedbackEnabled] = useState(config.feedbackEnabled ?? false);
  // Display-only preference, but it follows the same contract as the other
  // toggles: staged here, committed only when the settings save is accepted.
  const [autoExpandCot, setAutoExpandCotDraft] = useState(() => autoExpandCotEnabled());
  const savedHideCompileMode = useCompileModeHidden();
  const [hideCompileDraft, setHideCompileDraft] = useState<boolean>();
  const hideCompileMode = hideCompileDraft ?? savedHideCompileMode;
  const [usageVisibility, setUsageDraft] = useState(currentUsageVisibility);
  const [composerButtons, setComposerButtonsDraft] = useState(currentComposerButtons);
  const [streamingBehavior, setStreamingBehaviorDraft] = useState(currentStreamingBehavior);
  const [landingBackground, setLandingBackgroundDraft] = useState(() => currentLandingBackground());
  const [customBackground, setCustomBackgroundDraft] = useState<CustomLandingBackground | null>(() => currentCustomLandingBackground());
  const [customBackgroundError, setCustomBackgroundError] = useState("");
  const [customGlslError, setCustomGlslError] = useState<string | null>(null);
  const [customBackgroundDragOver, setCustomBackgroundDragOver] = useState(false);
  const [customBgEditorOpen, setCustomBgEditorOpen] = useState(false);
  const [customBgTab, setCustomBgTab] = useState<"image" | "code">("image");
  const [customCodeText, setCustomCodeText] = useState(() => {
    const saved = currentCustomLandingBackground();
    return saved?.kind === "code" ? saved.code : "";
  });
  const [customCodeMode, setCustomCodeMode] = useState<"auto" | CustomCodeLanguage>(() => {
    const saved = currentCustomLandingBackground();
    if (saved?.kind !== "code") return "auto";
    return saved.language === detectCustomCodeLanguage(saved.code) ? "auto" : saved.language;
  });
  const [customCodeName, setCustomCodeName] = useState(() => {
    const saved = currentCustomLandingBackground();
    return saved?.kind === "code" ? saved.name : "";
  });
  const customImageInputRef = useRef<HTMLInputElement>(null);
  const customCodeInputRef = useRef<HTMLInputElement>(null);
  const customBackgroundPreviewDoc = React.useMemo(
    () => (customBackground?.kind === "code" && customBackground.language !== "glsl"
      ? buildCustomCodeBackgroundDocument(customBackground)
      : null),
    [customBackground],
  );
  const dark = useDarkMode();
  const [theme, setThemeDraft] = useState(currentThemePreference);
  const [accentColor, setAccentColorDraft] = useState(() => currentAccentColor());
  const [customAccentHexInput, setCustomAccentHexInput] = useState(() => currentCustomAccentHex());
  const [customAccentSecondaryManual, setCustomAccentSecondaryManual] = useState(() => currentCustomAccentSecondaryHex() !== null);
  const [customAccentSecondaryHexInput, setCustomAccentSecondaryHexInput] = useState(
    () => currentCustomAccentSecondaryHex() ?? deriveSecondaryAccentHex(currentCustomAccentHex()),
  );
  const [customAccentHexError, setCustomAccentHexError] = useState("");
  const previewCustomAccentHex = normalizeHexColor(customAccentHexInput) ?? currentCustomAccentHex();
  const previewCustomAccentSecondaryHex = customAccentSecondaryManual
    ? (normalizeHexColor(customAccentSecondaryHexInput) ?? deriveSecondaryAccentHex(previewCustomAccentHex))
    : deriveSecondaryAccentHex(previewCustomAccentHex);
  const [completionNotifications, setCompletionNotificationsDraft] = useState(() => completionNotificationsEnabled());
  const [completionNotificationSound, setCompletionNotificationSoundDraft] = useState(() => completionNotificationSoundEnabled());
  const [desktopNotificationPermission, setDesktopNotificationPermission] = useState<NotificationPermissionState | null>(
    () => (isTauriDesktop() ? cachedDesktopNotificationPermission : null),
  );
  const [requestingNotificationPermission, setRequestingNotificationPermission] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saveError, setSaveError] = useState("");
  // The modal mounts before the background Run re-read finishes, so it can
  // briefly hold a stale conversation config. Adopt the refreshed config while
  // the draft is untouched; once the user edits, their draft wins.
  const dirtyRef = useRef(false);
  const syncedConfigRef = useRef(config);
  const markDirty = () => { dirtyRef.current = true; };
  const updateDraftConfig: React.Dispatch<React.SetStateAction<Config>> = (action) => {
    dirtyRef.current = true;
    setDraftConfig(action);
  };
  useEffect(() => {
    if (config === syncedConfigRef.current) return;
    syncedConfigRef.current = config;
    if (dirtyRef.current) return;
    setDraftConfig({ ...config });
    setAutoApprove(config.autoApprove ?? true);
    setPostTaskReview(config.postTaskReview ?? true);
    setIsolatedWorkspacesEnabled(config.isolatedWorkspacesEnabled ?? false);
    setMaxParallelInput(String(normalizeMaxParallel(config.maxParallel)));
    setMaxFeedbackInput(String(normalizeMaxFeedback(config.maxFeedback)));
    setFeedbackEnabled(config.feedbackEnabled ?? false);
  }, [config]);
  const save = async () => {
    if (savingRef.current) return;
    const normalizedCustomAccentHex = normalizeHexColor(customAccentHexInput);
    const normalizedCustomSecondaryHex = customAccentSecondaryManual
      ? normalizeHexColor(customAccentSecondaryHexInput)
      : null;
    if (accentColor === "custom" && !normalizedCustomAccentHex) {
      setCustomAccentHexError(t("请输入有效的 3 位或 6 位 Hex 颜色，例如 {0}。", DEFAULT_CUSTOM_ACCENT_HEX));
      return;
    }
    if (accentColor === "custom" && customAccentSecondaryManual && !normalizedCustomSecondaryHex) {
      setCustomAccentHexError(t("请输入有效的 3 位或 6 位次重点色 Hex 颜色，例如 {0}。", deriveSecondaryAccentHex(previewCustomAccentHex)));
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveError("");
    setCustomAccentHexError("");
    const maxParallel = normalizeMaxParallel(maxParallelInput);
    const maxFeedback = normalizeMaxFeedback(maxFeedbackInput);
    setMaxParallelInput(String(maxParallel));
    setMaxFeedbackInput(String(maxFeedback));
    try {
      const ok = await onSaveConfig({
        ...normalizeModelThinkingLevels(draftConfig, catalog, directConversation), autoApprove, postTaskReview, isolatedWorkspacesEnabled,
        maxParallel, maxFeedback, feedbackEnabled,
      }, hideCompileDraft);
      if (ok === false) {
        savingRef.current = false;
        setSaving(false);
        return;
      }
      // The backend accepted the save, so the browser draft may commit too:
      // cancelling or failing the save leaves the stored preference untouched.
      setAutoExpandCot(autoExpandCot);
      setUsageVisibility(usageVisibility);
      setComposerButtons(composerButtons);
      setStreamingBehavior(streamingBehavior);
      setCustomLandingBackground(customBackground);
      setLandingBackground(landingBackground === "custom" && !customBackground ? "grid" : landingBackground);
      if (normalizedCustomAccentHex) setCustomAccentHex(normalizedCustomAccentHex);
      setCustomAccentSecondaryHex(customAccentSecondaryManual ? normalizedCustomSecondaryHex : null);
      setAccentColor(accentColor);
      setThemePreference(theme);
      setCompletionNotifications(completionNotifications);
      setCompletionNotificationSound(completionNotificationSound);
      if (completionNotifications) prepareBrowserNotifications();
    } catch (error) {
      savingRef.current = false;
      setSaving(false);
      setSaveError(String(error));
    }
  };
  const [catalog, setCatalog] = useState<ProviderCatalog | undefined>(() => providerAuth.getCachedCatalog() ?? undefined);
  useEffect(() => providerAuth.subscribeCatalog(() => setCatalog(providerAuth.getCachedCatalog() ?? undefined)), []);
  useEffect(() => {
    if (!isOpen || !isTauriDesktop()) return;
    let cancelled = false;
    const syncPermission = () => {
      void getNotificationPermissionStatus().then((status) => {
        cachedDesktopNotificationPermission = status;
        if (!cancelled) setDesktopNotificationPermission(status);
      });
    };
    syncPermission();
    window.addEventListener("focus", syncPermission);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", syncPermission);
    };
  }, [isOpen]);
  const oauthRef = useRef<(id: string) => void>(null);
  const radius = catalog?.providers.find(provider => provider.id === "radius");
  const [catalogBusy, setCatalogBusy] = useState(() => !providerAuth.getCachedCatalog());
  const usageOptions = [
    ["codex", t("显示 Codex 剩余额度"), t("登录 OpenAI Codex 后，在侧栏底部显示额度环。仅支持Codex登陆，OpenAI登陆不支持。")],
    ["claude", t("显示 Claude 剩余额度"), t("使用 Anthropic 订阅登录后，在侧栏底部显示 Claude 套餐额度。")],
  ] as const;
  const [pendingLanguage, setPendingLanguage] = useState<LanguagePreference | null>(null);
  const [languageError, setLanguageError] = useState("");
  const sectionsRef = useRef<HTMLDivElement>(null);
  const languageLabels: Record<LanguagePreference, string> = {
    auto: t("跟随系统"),
    "zh-CN": t("中文"),
    en: t("英文"),
  };

  const dialogRef = useDialogFocus<HTMLElement>({
    open: isOpen,
    onClose: () => { if (!savingRef.current && pendingLanguage === null) onClose(); },
  });
  const isPresent = useIsPresent();
  const wasPresentRef = useRef(isPresent);
  // If the modal is reopened before AnimatePresence finishes its exit
  // animation, React reuses the mounted instance; reset staged drafts so
  // cancelled edits never leak into the new session.
  useEffect(() => {
    const wasPresent = wasPresentRef.current;
    wasPresentRef.current = isPresent;
    if (!wasPresent && isPresent) {
      savingRef.current = false;
      setSaving(false);
      dirtyRef.current = false;
      syncedConfigRef.current = config;
      setDraftConfig({ ...config });
      setAutoApprove(config.autoApprove ?? true);
      setPostTaskReview(config.postTaskReview ?? true);
      setIsolatedWorkspacesEnabled(config.isolatedWorkspacesEnabled ?? false);
      setMaxParallelInput(String(normalizeMaxParallel(config.maxParallel)));
      setMaxFeedbackInput(String(normalizeMaxFeedback(config.maxFeedback)));
      setFeedbackEnabled(config.feedbackEnabled ?? false);
      setAutoExpandCotDraft(autoExpandCotEnabled());
      setHideCompileDraft(undefined);
      setUsageDraft(currentUsageVisibility());
      setComposerButtonsDraft(currentComposerButtons());
      setStreamingBehaviorDraft(currentStreamingBehavior());
      const savedCustomBg = currentCustomLandingBackground();
      setLandingBackgroundDraft(currentLandingBackground());
      setCustomBackgroundDraft(savedCustomBg);
      setCustomBackgroundError("");
      setCustomGlslError(null);
      setCustomBackgroundDragOver(false);
      setCustomBgEditorOpen(false);
      setCustomBgTab(savedCustomBg?.kind === "code" ? "code" : "image");
      setCustomCodeText(savedCustomBg?.kind === "code" ? savedCustomBg.code : "");
      setCustomCodeMode(
        savedCustomBg?.kind === "code"
          ? (savedCustomBg.language === detectCustomCodeLanguage(savedCustomBg.code) ? "auto" : savedCustomBg.language)
          : "auto",
      );
      setCustomCodeName(savedCustomBg?.kind === "code" ? savedCustomBg.name : "");
      const savedPrimaryHex = currentCustomAccentHex();
      const savedSecondaryHex = currentCustomAccentSecondaryHex();
      setThemeDraft(currentThemePreference());
      setAccentColorDraft(currentAccentColor());
      setCustomAccentHexInput(savedPrimaryHex);
      setCustomAccentSecondaryManual(savedSecondaryHex !== null);
      setCustomAccentSecondaryHexInput(savedSecondaryHex ?? deriveSecondaryAccentHex(savedPrimaryHex));
      setCustomAccentHexError("");
      setCompletionNotificationsDraft(completionNotificationsEnabled());
      setCompletionNotificationSoundDraft(completionNotificationSoundEnabled());
      setSaveError("");
      setLanguageError("");
      setPendingLanguage(null);
    }
  }, [isPresent, config]);

  const defaultCodeDisplayName = (language: CustomCodeLanguage) => {
    if (language === "glsl") return "shader.glsl";
    if (language === "js") return "canvas.js";
    if (language === "svg") return "pattern.svg";
    if (language === "css") return "style.css";
    return "background.html";
  };
  const isDefaultCodeDisplayName = (name: string) =>
    name === "shader.glsl" || name === "canvas.js" || name === "pattern.svg" || name === "style.css" || name === "background.html";

  const selectCustomBackground = (next: CustomLandingBackground) => {
    if (next.kind === "code" && isTauriDesktop() && next.language === "js") {
      setCustomBackgroundError(t("桌面端不执行背景脚本。请使用图片、静态 HTML、CSS、SVG 或 GLSL。"));
      return;
    }
    setCustomBackgroundDraft(next);
    setLandingBackgroundDraft("custom");
  };

  const applyCustomCodeDraft = (
    nextText: string,
    nextMode: "auto" | CustomCodeLanguage,
    explicitName?: string,
  ) => {
    setCustomCodeText(nextText);
    setCustomCodeMode(nextMode);
    setCustomBackgroundError("");
    setCustomGlslError(null);
    if (explicitName !== undefined) setCustomCodeName(explicitName);

    if (nextText.trim().length === 0) {
      if (customBackground?.kind === "code") {
        setCustomBackgroundDraft(null);
        setLandingBackgroundDraft((current) => (current === "custom" ? "grid" : current));
      }
      return;
    }

    if (new Blob([nextText]).size > MAX_CUSTOM_CODE_BYTES) {
      setCustomBackgroundError(t("背景文件过大，请压缩后重试。"));
      return;
    }
    const language = nextMode === "auto" ? detectCustomCodeLanguage(nextText) : nextMode;
    const candidateName = (explicitName !== undefined ? explicitName : customCodeName).trim();
    const resolvedName = !candidateName || (explicitName === undefined && isDefaultCodeDisplayName(candidateName))
      ? defaultCodeDisplayName(language)
      : candidateName;
    if (explicitName === undefined) setCustomCodeName(resolvedName);
    selectCustomBackground({ kind: "code", name: resolvedName, language, code: nextText });
  };

  const handleCustomBackgroundFile = async (file: File, options?: { preferSvgAsCode?: boolean; closeOnImage?: boolean }) => {
    setCustomBackgroundError("");
    setCustomGlslError(null);
    try {
      const parsed = await parseCustomBackgroundFile(file, { preferSvgAsCode: options?.preferSvgAsCode });
      selectCustomBackground(parsed);
      if (parsed.kind === "code") {
        setCustomBgTab("code");
        setCustomCodeText(parsed.code);
        setCustomCodeMode(parsed.language);
        setCustomCodeName(parsed.name);
      } else {
        setCustomBgTab("image");
        if (options?.closeOnImage) setCustomBgEditorOpen(false);
      }
    } catch (error) {
      if (error instanceof CustomBackgroundError) {
        if (error.code === "unsupported") {
          setCustomBackgroundError(t("仅支持上传图片（PNG / JPG / WebP / GIF / AVIF / SVG）或代码文件（HTML / CSS / SVG / JS / GLSL）。"));
        } else if (error.code === "empty") {
          setCustomBackgroundError(t("上传的代码文件为空。"));
        } else if (error.code === "too-large") {
          setCustomBackgroundError(t("背景文件过大，请压缩后重试。"));
        } else {
          setCustomBackgroundError(t("无法读取该背景文件，请重试。"));
        }
      } else {
        setCustomBackgroundError(t("无法读取该背景文件，请重试。"));
      }
    }
  };

  const handleCustomImageInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void handleCustomBackgroundFile(file, { closeOnImage: true });
  };

  const handleCustomCodeInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void handleCustomBackgroundFile(file, { preferSvgAsCode: true });
  };

  const handleRemoveCustomBackground = () => {
    setCustomBackgroundDraft(null);
    setCustomBackgroundError("");
    setCustomGlslError(null);
    setCustomCodeText("");
    setCustomCodeMode("auto");
    setCustomCodeName("");
    setCustomBgEditorOpen(false);
    setLandingBackgroundDraft((current) => (current === "custom" ? "grid" : current));
  };

  const openCustomBackgroundEditor = (initialTab?: "image" | "code") => {
    if (initialTab) {
      setCustomBgTab(initialTab);
    } else if (customBackground) {
      setCustomBgTab(customBackground.kind);
    }
    setCustomBackgroundError("");
    setCustomBgEditorOpen((open) => (initialTab ? true : !open));
  };

  const handleCustomBackgroundDragOver = (event: React.DragEvent) => {
    if (saving) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!customBackgroundDragOver) setCustomBackgroundDragOver(true);
  };

  const handleCustomBackgroundDragLeave = (event: React.DragEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setCustomBackgroundDragOver(false);
    }
  };

  const handleCustomBackgroundDrop = (event: React.DragEvent) => {
    event.preventDefault();
    setCustomBackgroundDragOver(false);
    if (saving) return;
    const file = event.dataTransfer.files?.[0];
    if (file) void handleCustomBackgroundFile(file, { closeOnImage: true });
  };

  const onDesktopDrop = useStableCallback(async (target: Element | null, paths?: string[]) => {
    const over = !saving && !!target?.closest("[data-background-drop]");
    setCustomBackgroundDragOver(over && !paths);
    if (!over || !paths?.length) return;
    try {
      const file = await readDesktopDrop(paths[0], MAX_CUSTOM_IMAGE_RAW_BYTES);
      if (file instanceof File) await handleCustomBackgroundFile(file, { closeOnImage: true });
    } catch (error) {
      setCustomBackgroundError(error === "too-large" ? t("背景文件过大，请压缩后重试。") : t("无法读取该背景文件，请重试。"));
    }
  });
  useEffect(() => isOpen ? subscribeDesktopDrop(onDesktopDrop) : undefined, [isOpen, onDesktopDrop]);

  if (!isOpen) return null;

  const dialogMotion = largeDialogMotion(reduceMotion);
  const veilMotion = dialogVeilMotion(reduceMotion);

  const content = (
    <div
      className="modal-backdrop subtle-backdrop"
      inert={!isPresent || undefined}
      style={!isPresent ? { pointerEvents: "none" } : undefined}
    >
      {/* Light translucent veil only: a full-screen backdrop-filter forced the
          browser onto a slow compositing path and made even modal scrolling
          janky. Only this layer fades, via a cheap compositor opacity change. */}
      <motion.div
        className="modal-backdrop-tint"
        aria-hidden="true"
        {...veilMotion}
      />
      <motion.section
        className="modal settings-modal surface-modal"
        ref={dialogRef}
        tabIndex={-1}
        inert={pendingLanguage !== null}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={saving}
        {...dialogMotion}
      >
        <header className="settings-modal-header">
          <div className="settings-header-title-wrap">
            <span className="settings-brand-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <h2 id={titleId}>Settings</h2>
          </div>
          <button type="button" className="icon-button" aria-label={t("关闭弹窗")} disabled={saving} onClick={onClose}>
            <X size={16} />
          </button>
        </header>

        <div className="settings-modal-content">
          <div className="settings-body">
            <SettingsNav sectionsRef={sectionsRef} saving={saving} focusUpdate={focusUpdate} />

            <div className="settings-sections" ref={sectionsRef}>
            <section className="settings-card" aria-labelledby="provider-settings-title">
              <ProviderSettings oauthRef={oauthRef} onCatalogChange={setCatalog} onBusyChange={setCatalogBusy} />
            </section>

            <section className="settings-card" aria-labelledby="role-model-settings-title">
              <div className="settings-card-title">
                <Terminal size={16} />
                <h4 id="role-model-settings-title">{t("模型配置")}</h4>
                <span className={`settings-scope-badge${conversationScoped ? " is-conversation" : ""}`}>
                  {conversationScoped ? t("当前对话") : t("全局默认")}
                </span>
              </div>
              <RoleModelSettings config={draftConfig} setConfig={updateDraftConfig} catalog={catalog}
                directConversation={directConversation} envOverrides={envOverrides} busy={catalogBusy || saving} />
            </section>

            <ExtensionSettings disabled={saving} />
            <HarnessSettings disabled={saving} repository={config.repository} />

            <section className="settings-card" aria-labelledby="execution-planning-settings-title">
              <div className="settings-card-title">
                <GitBranch size={16} />
                <h4 id="execution-planning-settings-title">{t("Compile模式设置")}</h4>
              </div>
              <div className="settings-group-surface">
              <label className="settings-toggle-row">
                <span>
                  <strong>Auto Approve</strong>
                  <small>{t("自动批准执行计划并立即开始运行。")}</small>
                </span>
                <input
                  type="checkbox"
                  checked={autoApprove}
                  disabled={saving}
                  onChange={(event) => { markDirty(); setAutoApprove(event.target.checked); }}
                  aria-label={t("Auto Approve Planner 图纸")}
                />
              </label>
              <label className="settings-toggle-row">
                <span>
                  <strong>{t("任务后 Planner 复盘")}</strong>
                  <small>{t("任务完成后由 Planner 自动复盘结果并推进下一步。")}</small>
                </span>
                <input
                  type="checkbox"
                  checked={postTaskReview}
                  disabled={saving}
                  onChange={(event) => { markDirty(); setPostTaskReview(event.target.checked); }}
                  aria-label={t("任务后 Planner 复盘")}
                />
              </label>
              <label className="settings-toggle-row">
                <span>
                  <strong>{t("独立工作区")}</strong>
                  <small>{t("允许 Planner 为节点分配独立工作区。关闭后，所有节点共享源工作区。")}</small>
                </span>
                <input
                  type="checkbox"
                  checked={isolatedWorkspacesEnabled}
                  disabled={saving}
                  onChange={(event) => { markDirty(); setIsolatedWorkspacesEnabled(event.target.checked); }}
                  aria-label={t("独立工作区")}
                />
              </label>
              <label className="settings-toggle-row">
                <span>
                  <strong>{t("启用 Feedback")}</strong>
                  <small>{t("支持在执行图中添加反馈回路，让节点根据下游反馈优化。")}</small>
                </span>
                <input
                  type="checkbox"
                  checked={feedbackEnabled}
                  disabled={saving}
                  onChange={(event) => { markDirty(); setFeedbackEnabled(event.target.checked); }}
                  aria-label={t("启用 Feedback")}
                />
              </label>
              <label className="settings-number-row">
                <span>
                  <strong>{t("可并行 Agent 数量")}</strong>
                  <small>{t("同时运行的 Agent 上限（2–40，默认 20），提升复杂任务的并行速度。")}</small>
                </span>
                <input
                  type="number"
                  min={MIN_MAX_PARALLEL}
                  max={MAX_MAX_PARALLEL}
                  step={1}
                  inputMode="numeric"
                  value={maxParallelInput}
                  disabled={saving}
                  onChange={(event) => {
                    markDirty();
                    setMaxParallelInput(event.target.value);
                  }}
                  onBlur={() => {
                    setMaxParallelInput(String(normalizeMaxParallel(maxParallelInput)));
                  }}
                  aria-label={t("可并行 Agent 数量")}
                />
              </label>
              <label className="settings-number-row">
                <span>
                  <strong>{t("Feedback反馈预算")}</strong>
                  <small>{t("单次运行中允许Feedback自动返工的最大次数（2–40，默认 4）。")}</small>
                </span>
                <input
                  type="number"
                  min={MIN_MAX_FEEDBACK}
                  max={MAX_MAX_FEEDBACK}
                  step={1}
                  inputMode="numeric"
                  value={maxFeedbackInput}
                  disabled={saving || !feedbackEnabled}
                  onChange={(event) => {
                    markDirty();
                    setMaxFeedbackInput(event.target.value);
                  }}
                  onBlur={() => {
                    setMaxFeedbackInput(String(normalizeMaxFeedback(maxFeedbackInput)));
                  }}
                  aria-label={t("Feedback反馈预算")}
                />
              </label>
              </div>
            </section>

            <section className="settings-card" aria-labelledby="ui-settings-title">
              <div className="settings-card-title">
                <Wallpaper size={16} />
                <h4 id="ui-settings-title">{t("UI设置")}</h4>
              </div>
              <div className="settings-group-surface">
              <label className="settings-toggle-row">
                <span>
                  <strong>{t("打开 Compile 模式")}</strong>
                  <small>{t("在新对话中显示 Direct / Compile 切换按钮，并启用 Compile 预热。")}</small>
                </span>
                <input
                  type="checkbox"
                  checked={!hideCompileMode}
                  disabled={saving}
                  onChange={(event) => setHideCompileDraft(!event.target.checked)}
                  aria-label={t("打开 Compile 模式")}
                />
              </label>
              <label className="settings-toggle-row">
                <span>
                  <strong>{t("执行时自动展开思维链")}</strong>
                  <small>{t("Agent 思考时自动展开推理过程，实时查看思路。")}</small>
                </span>
                <input
                  type="checkbox"
                  checked={autoExpandCot}
                  disabled={saving}
                  onChange={(event) => setAutoExpandCotDraft(event.target.checked)}
                  aria-label={t("执行时自动展开思维链")}
                />
              </label>
              <label className="settings-toggle-row">
                <span>
                  <strong>{t("对话完成系统通知")}</strong>
                  <small>{t("后台任务完成时推送系统通知并预览最终回复，无需一直盯屏。")}</small>
                </span>
                <input
                  type="checkbox"
                  checked={completionNotifications}
                  disabled={saving}
                  onChange={(event) => setCompletionNotificationsDraft(event.target.checked)}
                  aria-label={t("对话完成系统通知")}
                />
              </label>
              {isTauriDesktop() && completionNotifications && desktopNotificationPermission === "denied" && (
                <div className="settings-notification-permission-bar is-warning" role="status">
                  <span className="settings-notification-permission-text">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>{t("系统通知权限未开启，请在系统设置中允许 Pi^n 发送通知。")}</span>
                  </span>
                  <button
                    type="button"
                    className="settings-notification-permission-btn"
                    disabled={saving}
                    onClick={() => void openDesktopNotificationSettings()}
                  >
                    {t("打开系统通知设置")}
                  </button>
                </div>
              )}
              {isTauriDesktop() && completionNotifications && desktopNotificationPermission === "default" && (
                <div className="settings-notification-permission-bar" role="status">
                  <span className="settings-notification-permission-text">
                    <Info size={14} aria-hidden="true" />
                    <span>{t("尚未授予系统通知权限，授权后才能在后台收到对话完成提醒。")}</span>
                  </span>
                  <button
                    type="button"
                    className="settings-notification-permission-btn"
                    disabled={saving || requestingNotificationPermission}
                    onClick={() => {
                      setRequestingNotificationPermission(true);
                      void requestBrowserNotificationPermission()
                        .then((status) => {
                          cachedDesktopNotificationPermission = status;
                          setDesktopNotificationPermission(status);
                        })
                        .finally(() => setRequestingNotificationPermission(false));
                    }}
                  >
                    {t("允许系统通知")}
                  </button>
                </div>
              )}
              <label className={`settings-toggle-row is-suboption${!completionNotifications ? " is-disabled" : ""}`}>
                <span>
                  <strong>{t("通知提示音")}</strong>
                  <small>{t("收到完成通知时播放提示音；关闭则静音提醒。")}</small>
                </span>
                <input
                  type="checkbox"
                  checked={completionNotificationSound}
                  disabled={saving || !completionNotifications}
                  onChange={(event) => setCompletionNotificationSoundDraft(event.target.checked)}
                  aria-label={t("通知提示音")}
                />
              </label>
              <label className="settings-toggle-row settings-select-row">
                <span>
                  <strong>{t("运行时发送消息")}</strong>
                  <small>{t("Steer 在下一次模型调用前发送。Queue 等模型给出最终回复后再发送，也可点击排队消息下方的 ↑ 打断并立即发送。")}</small>
                </span>
                <SettingsSelect
                  label={t("运行时发送消息")}
                  value={streamingBehavior}
                  disabled={saving}
                  options={[{ value: "steer", label: "Steer" }, { value: "followUp", label: "Queue" }]}
                  onChange={setStreamingBehaviorDraft}
                />
              </label>
              <div className="settings-toggle-row settings-composer-row">
                <span>
                  <strong>{t("输入框按钮")}</strong>
                  <small>{t("点亮图标，在输入框左下角显示对应按钮。")}</small>
                </span>
                <div className="settings-composer-buttons" role="group" aria-label={t("输入框按钮")}>
                  {([
                    ["attachment", Paperclip, t("附件")],
                    ["terminal", TerminalSquare, t("终端")],
                    ["ambientHook", Radio, "Ambient Hook"],
                  ] as const).map(([key, Icon, label]) => (
                    <button key={key} type="button" aria-label={label} aria-pressed={composerButtons[key]}
                      disabled={saving} onClick={() => setComposerButtonsDraft(prev => ({ ...prev, [key]: !prev[key] }))}>
                      <Icon size={key === "ambientHook" ? 20 : 18} strokeWidth={1.7} aria-hidden="true" />
                    </button>
                  ))}
                </div>
              </div>
              {usageOptions.map(([key, label, description]) => (
                <label key={key} className="settings-toggle-row">
                  <span>
                    <strong>{label}</strong>
                    <small>{description}</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={usageVisibility[key]}
                    disabled={saving}
                    onChange={event => setUsageDraft({ ...usageVisibility, [key]: event.target.checked })}
                    aria-label={label}
                  />
                </label>
              ))}
              </div>
              <h5 className="settings-ui-group-title">{t("重点色")}</h5>
              <p className="section-desc">{t("选择消息气泡、输入框控件与运行呼吸灯的重点色风格。")}</p>
              <fieldset className="settings-accent-options" disabled={saving}>
                <legend className="sr-only">{t("重点色")}</legend>
                <label className={`settings-accent-option ${accentColor === "blue" ? "is-selected" : ""}`}>
                  <span className="settings-background-preview settings-accent-preview is-blue" aria-hidden="true">
                    <span className="settings-accent-preview-sidebar">
                      <span className="settings-accent-preview-card">
                        <span className="settings-accent-preview-dot" />
                        <span className="settings-accent-preview-line" />
                      </span>
                      <span className="settings-accent-preview-line is-muted" />
                    </span>
                    <span className="settings-accent-preview-main">
                      <span className="settings-accent-preview-bubble" />
                      <span className="settings-accent-preview-composer">
                        <span className="settings-accent-preview-pill" />
                        <span className="settings-accent-preview-send" />
                      </span>
                    </span>
                  </span>
                  <span className="settings-background-option-label">
                    <input type="radio" name="accent-color" value="blue" checked={accentColor === "blue"}
                      onChange={() => {
                        setAccentColorDraft("blue");
                        setCustomAccentHexError("");
                      }} />
                    <span><strong>{t("蓝色")}</strong><small>{t("蓝色气泡、控件和呼吸灯")}</small></span>
                  </span>
                </label>
                <label className={`settings-accent-option ${accentColor === "black" ? "is-selected" : ""}`}>
                  <span className="settings-background-preview settings-accent-preview is-black" aria-hidden="true">
                    <span className="settings-accent-preview-sidebar">
                      <span className="settings-accent-preview-card">
                        <span className="settings-accent-preview-dot" />
                        <span className="settings-accent-preview-line" />
                      </span>
                      <span className="settings-accent-preview-line is-muted" />
                    </span>
                    <span className="settings-accent-preview-main">
                      <span className="settings-accent-preview-bubble" />
                      <span className="settings-accent-preview-composer">
                        <span className="settings-accent-preview-pill" />
                        <span className="settings-accent-preview-send" />
                      </span>
                    </span>
                  </span>
                  <span className="settings-background-option-label">
                    <input type="radio" name="accent-color" value="black" checked={accentColor === "black"}
                      onChange={() => {
                        setAccentColorDraft("black");
                        setCustomAccentHexError("");
                      }} />
                    <span><strong>{t("中性色")}</strong><small>{t("随主题调整深浅的灰阶配色")}</small></span>
                  </span>
                </label>
                <div className={`settings-accent-option settings-accent-option-custom ${accentColor === "custom" ? "is-selected" : ""}`}>
                  <label className="settings-background-option-hit">
                    <span
                      className="settings-background-preview settings-accent-preview is-custom"
                      aria-hidden="true"
                      style={{
                        "--custom-accent-color": previewCustomAccentHex,
                        "--custom-accent-dark-rgb": darkAccentRgbTriplet(previewCustomAccentHex),
                        "--custom-accent-secondary-color": previewCustomAccentSecondaryHex,
                      } as React.CSSProperties}
                    >
                      <span className="settings-accent-preview-sidebar">
                        <span className="settings-accent-preview-card">
                          <span className="settings-accent-preview-dot" />
                          <span className="settings-accent-preview-line" />
                        </span>
                        <span className="settings-accent-preview-line is-muted" />
                      </span>
                      <span className="settings-accent-preview-main">
                        <span className="settings-accent-preview-bubble" />
                        <span className="settings-accent-preview-composer">
                          <span className="settings-accent-preview-pill" />
                          <span className="settings-accent-preview-send" />
                        </span>
                      </span>
                    </span>
                    <span className="settings-background-option-label settings-accent-custom-label">
                      <input
                        type="radio"
                        name="accent-color"
                        value="custom"
                        checked={accentColor === "custom"}
                        onChange={() => {
                          setAccentColorDraft("custom");
                          setCustomAccentHexError("");
                        }}
                      />
                      <span><strong>{t("自定义")}</strong></span>
                    </span>
                  </label>
                  <div className="settings-accent-hex-stack">
                    <div className="settings-accent-hex-row">
                      <span className="settings-accent-hex-tag">{t("主色")}</span>
                      <input
                        type="color"
                        className="settings-accent-color-picker"
                        disabled={saving}
                        value={previewCustomAccentHex}
                        aria-label={t("选择自定义主重点色")}
                        onChange={(event) => {
                          const next = event.target.value.toUpperCase();
                          setCustomAccentHexInput(next);
                          if (!customAccentSecondaryManual) {
                            setCustomAccentSecondaryHexInput(deriveSecondaryAccentHex(next));
                          }
                          setCustomAccentHexError("");
                          setAccentColorDraft("custom");
                        }}
                      />
                      <input
                        type="text"
                        className={`settings-accent-hex-input${customAccentHexError && !normalizeHexColor(customAccentHexInput) ? " is-invalid" : ""}`}
                        disabled={saving}
                        value={customAccentHexInput}
                        placeholder={DEFAULT_CUSTOM_ACCENT_HEX}
                        maxLength={7}
                        spellCheck={false}
                        autoComplete="off"
                        aria-label={t("自定义重点色十六进制值")}
                        onChange={(event) => {
                          const raw = event.target.value;
                          setCustomAccentHexInput(raw);
                          setAccentColorDraft("custom");
                          const parsed = normalizeHexColor(raw);
                          if (parsed) {
                            if (!customAccentSecondaryManual) {
                              setCustomAccentSecondaryHexInput(deriveSecondaryAccentHex(parsed));
                            }
                            setCustomAccentHexError("");
                          }
                        }}
                        onBlur={() => {
                          const normalized = normalizeHexColor(customAccentHexInput);
                          if (normalized) {
                            setCustomAccentHexInput(normalized);
                            if (!customAccentSecondaryManual) {
                              setCustomAccentSecondaryHexInput(deriveSecondaryAccentHex(normalized));
                            }
                            setCustomAccentHexError("");
                          } else if (accentColor === "custom") {
                            setCustomAccentHexError(t("请输入有效的 3 位或 6 位 Hex 颜色，例如 {0}。", DEFAULT_CUSTOM_ACCENT_HEX));
                          }
                        }}
                      />
                    </div>
                    <div className="settings-accent-hex-row">
                      <span className="settings-accent-hex-tag">{t("次色")}</span>
                      <input
                        type="color"
                        className="settings-accent-color-picker"
                        disabled={saving}
                        value={previewCustomAccentSecondaryHex}
                        aria-label={t("选择自定义次重点色")}
                        onChange={(event) => {
                          const next = event.target.value.toUpperCase();
                          setCustomAccentSecondaryManual(true);
                          setCustomAccentSecondaryHexInput(next);
                          setCustomAccentHexError("");
                          setAccentColorDraft("custom");
                        }}
                      />
                      <input
                        type="text"
                        className={`settings-accent-hex-input${customAccentHexError && customAccentSecondaryManual && !normalizeHexColor(customAccentSecondaryHexInput) ? " is-invalid" : ""}`}
                        disabled={saving}
                        value={customAccentSecondaryHexInput}
                        placeholder={deriveSecondaryAccentHex(previewCustomAccentHex)}
                        maxLength={7}
                        spellCheck={false}
                        autoComplete="off"
                        aria-label={t("自定义次重点色十六进制值")}
                        onChange={(event) => {
                          const raw = event.target.value;
                          setCustomAccentSecondaryHexInput(raw);
                          setAccentColorDraft("custom");
                          if (raw.trim() === "") {
                            setCustomAccentSecondaryManual(false);
                            setCustomAccentHexError("");
                          } else {
                            setCustomAccentSecondaryManual(true);
                            if (normalizeHexColor(raw)) {
                              setCustomAccentHexError("");
                            }
                          }
                        }}
                        onBlur={() => {
                          if (customAccentSecondaryHexInput.trim() === "") {
                            setCustomAccentSecondaryManual(false);
                            setCustomAccentSecondaryHexInput(deriveSecondaryAccentHex(previewCustomAccentHex));
                            setCustomAccentHexError("");
                            return;
                          }
                          const normalized = normalizeHexColor(customAccentSecondaryHexInput);
                          if (normalized) {
                            setCustomAccentSecondaryHexInput(normalized);
                            setCustomAccentHexError("");
                          } else if (accentColor === "custom") {
                            setCustomAccentHexError(t("请输入有效的 3 位或 6 位次重点色 Hex 颜色，例如 {0}。", deriveSecondaryAccentHex(previewCustomAccentHex)));
                          }
                        }}
                      />
                      {customAccentSecondaryManual && (
                        <button
                          type="button"
                          className="settings-accent-hex-reset"
                          disabled={saving}
                          aria-label={t("恢复自动次重点色")}
                          title={t("恢复自动次重点色")}
                          onClick={() => {
                            setCustomAccentSecondaryManual(false);
                            setCustomAccentSecondaryHexInput(deriveSecondaryAccentHex(previewCustomAccentHex));
                            setCustomAccentHexError("");
                          }}
                        >
                          <RotateCcw size={11} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </fieldset>
              {customAccentHexError && (
                <p role="alert" className="settings-language-error">{customAccentHexError}</p>
              )}
              <h5 className="settings-ui-group-title">{t("首页背景")}</h5>
              <p className="section-desc">{t("自定义首页视觉风格。")}</p>
              <fieldset className="settings-background-options" disabled={saving}>
                <legend className="sr-only">{t("首页背景")}</legend>
                <label className={`settings-background-option ${landingBackground === "grid" ? "is-selected" : ""}`}>
                  <span className="settings-background-preview settings-background-preview-grid" aria-hidden="true" />
                  <span className="settings-background-option-label">
                    <input type="radio" name="landing-background" value="grid" checked={landingBackground === "grid"}
                      onChange={() => setLandingBackgroundDraft("grid")} />
                    <span>
                      <strong>{dark ? t("浅灰格子") : t("三色格子")}</strong>
                      <small>{dark ? t("深灰背景上的浅灰细线") : t("图标三色细线格子背景")}</small>
                    </span>
                  </span>
                </label>
                <label className={`settings-background-option ${landingBackground === "paths" ? "is-selected" : ""}`}>
                  <span className="settings-background-preview settings-background-preview-paths" aria-hidden="true">
                    <svg viewBox="0 0 240 80" preserveAspectRatio="xMidYMid slice" fill="none">
                      <path d="M-25 8 C25 -4 45 72 107 58 S188 0 265 20" />
                      <path d="M-25 20 C25 8 45 84 107 70 S188 12 265 32" />
                      <path d="M-25 -4 C25 -16 45 60 107 46 S188 -12 265 8" />
                      <path d="M-25 32 C25 20 45 96 107 82 S188 24 265 44" />
                    </svg>
                  </span>
                  <span className="settings-background-option-label">
                    <input type="radio" name="landing-background" value="paths" checked={landingBackground === "paths"}
                      onChange={() => setLandingBackgroundDraft("paths")} />
                    <span><strong>{t("动态线条")}</strong><small>{t("流畅动态线条背景")}</small></span>
                  </span>
                </label>
                {customBackground ? (
                  <div
                    data-background-drop
                    className={`settings-background-option settings-background-option-custom ${landingBackground === "custom" ? "is-selected" : ""}${customBackgroundDragOver ? " is-drag-over" : ""}`}
                    onDragOver={handleCustomBackgroundDragOver}
                    onDragLeave={handleCustomBackgroundDragLeave}
                    onDrop={handleCustomBackgroundDrop}
                  >
                    <label className="settings-background-option-hit">
                      <span className="settings-background-preview settings-background-preview-custom" aria-hidden="true">
                        {customBackground.kind === "image" ? (
                          <img
                            className="settings-background-preview-image"
                            src={customBackground.dataUrl}
                            alt=""
                            draggable={false}
                          />
                        ) : customBackground.language === "glsl" ? (
                          <GlslShaderCanvas
                            className="settings-background-preview-canvas"
                            code={customBackground.code}
                            active={isOpen}
                            onError={setCustomGlslError}
                          />
                        ) : (
                          <iframe
                            className="settings-background-preview-iframe"
                            title=""
                            sandbox={backgroundSandbox(customBackground.language, isTauriDesktop())}
                            srcDoc={customBackgroundPreviewDoc ?? ""}
                            tabIndex={-1}
                          />
                        )}
                      </span>
                      <span className="settings-background-option-label">
                        <input
                          type="radio"
                          name="landing-background"
                          value="custom"
                          checked={landingBackground === "custom"}
                          onChange={() => setLandingBackgroundDraft("custom")}
                        />
                        <span className="settings-background-option-text">
                          <strong>{t("自定义")}</strong>
                          <small title={customBackground.name}>{customBackground.name}</small>
                        </span>
                      </span>
                    </label>
                    <div className="settings-background-custom-actions">
                      <button
                        type="button"
                        className="settings-background-custom-action"
                        disabled={saving}
                        aria-label={t("编辑自定义背景")}
                        title={t("编辑自定义背景")}
                        onClick={() => openCustomBackgroundEditor(customBackground.kind)}
                      >
                        <Pencil size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="settings-background-custom-action"
                        disabled={saving}
                        aria-label={t("移除自定义背景")}
                        title={t("移除自定义背景")}
                        onClick={handleRemoveCustomBackground}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-background-drop
                    className={`settings-background-option settings-background-add${customBgEditorOpen ? " is-open" : ""}${customBackgroundDragOver ? " is-drag-over" : ""}`}
                    disabled={saving}
                    aria-label={t("上传自定义背景")}
                    aria-expanded={customBgEditorOpen}
                    onClick={() => openCustomBackgroundEditor()}
                    onDragOver={handleCustomBackgroundDragOver}
                    onDragLeave={handleCustomBackgroundDragLeave}
                    onDrop={handleCustomBackgroundDrop}
                  >
                    <span className="settings-background-add-icon" aria-hidden="true">
                      <Plus size={17} strokeWidth={1.6} />
                    </span>
                    <span className="settings-background-add-copy">
                      <strong>{t("自定义")}</strong>
                      <small>{t("图片或代码背景")}</small>
                    </span>
                  </button>
                )}
              </fieldset>
              <input
                ref={customImageInputRef}
                type="file"
                className="sr-only"
                accept="image/*,.svg"
                aria-label={t("上传图片背景")}
                onChange={handleCustomImageInputChange}
              />
              <input
                ref={customCodeInputRef}
                type="file"
                className="sr-only"
                accept=".html,.htm,.css,.svg,.js,.mjs,.glsl,.frag,.fs"
                aria-label={t("导入代码背景文件")}
                onChange={handleCustomCodeInputChange}
              />
              {customBgEditorOpen && (
                <div className="settings-custom-bg-panel" role="region" aria-label={t("自定义背景编辑器")}>
                  <div className="settings-custom-bg-panel-header">
                    <div className="settings-custom-bg-tabs" role="tablist" aria-label={t("背景来源")}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={customBgTab === "image"}
                        className={`settings-custom-bg-tab${customBgTab === "image" ? " is-active" : ""}`}
                        disabled={saving}
                        onClick={() => setCustomBgTab("image")}
                      >
                        <ImageIcon size={13} aria-hidden="true" />
                        <span>{t("图片")}</span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={customBgTab === "code"}
                        className={`settings-custom-bg-tab${customBgTab === "code" ? " is-active" : ""}`}
                        disabled={saving}
                        onClick={() => setCustomBgTab("code")}
                      >
                        <Code2 size={13} aria-hidden="true" />
                        <span>{t("代码")}</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      className="settings-custom-bg-close"
                      aria-label={t("收起自定义背景编辑器")}
                      onClick={() => setCustomBgEditorOpen(false)}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                  {customBgTab === "image" ? (
                    <button
                      type="button"
                      data-background-drop
                      className={`settings-custom-bg-dropzone${customBackgroundDragOver ? " is-drag-over" : ""}`}
                      disabled={saving}
                      onClick={() => customImageInputRef.current?.click()}
                      onDragOver={handleCustomBackgroundDragOver}
                      onDragLeave={handleCustomBackgroundDragLeave}
                      onDrop={handleCustomBackgroundDrop}
                    >
                      <Upload size={15} aria-hidden="true" />
                      <span>
                        <strong>{t("选择或拖拽图片文件")}</strong>
                        <small>PNG · JPG · WebP · GIF · AVIF · SVG</small>
                      </span>
                    </button>
                  ) : (
                    <div className="settings-custom-bg-code">
                      <div className="settings-custom-bg-code-toolbar">
                        <SettingsSelect
                          label={t("代码格式")}
                          disabled={saving}
                          value={customCodeMode}
                          options={[
                            { value: "auto", label: t("自动识别") },
                            { value: "html", label: "HTML" },
                            { value: "css", label: "CSS" },
                            { value: "svg", label: "SVG" },
                            { value: "js", label: "JS (Canvas)", disabled: isTauriDesktop() },
                            { value: "glsl", label: "GLSL (Shader)" },
                          ]}
                          onChange={mode => applyCustomCodeDraft(customCodeText, mode)}
                        />
                        {customCodeMode === "auto" && customCodeText.trim().length > 0 && (
                          <span className="settings-custom-bg-detected">
                            {t("已识别：{0}", detectCustomCodeLanguage(customCodeText).toUpperCase())}
                          </span>
                        )}
                        <button
                          type="button"
                          className="settings-custom-bg-import-btn"
                          disabled={saving}
                          onClick={() => customCodeInputRef.current?.click()}
                        >
                          <Upload size={12} aria-hidden="true" />
                          <span>{t("导入文件")}</span>
                        </button>
                      </div>
                      {isTauriDesktop() && !customBackgroundError && (
                        <small>{t("桌面端不执行背景脚本。请使用图片、静态 HTML、CSS、SVG 或 GLSL。")}</small>
                      )}
                      <textarea
                        className="settings-custom-bg-textarea"
                        rows={6}
                        disabled={saving}
                        spellCheck={false}
                        value={customCodeText}
                        aria-label={t("自定义背景代码")}
                        placeholder={t("直接粘贴 HTML / CSS / SVG / JS / GLSL 着色器代码，或点击右上角导入文件…")}
                        onChange={(event) => applyCustomCodeDraft(event.target.value, customCodeMode)}
                      />
                    </div>
                  )}
                </div>
              )}
              {(customBackgroundError || customGlslError) && (
                <p role="alert" className="settings-language-error">{customBackgroundError || customGlslError}</p>
              )}
            </section>

            <section className="settings-card autostart-settings" aria-labelledby="autostart-settings-title">
              <div className="settings-card-title">
                <Power size={16} aria-hidden="true" />
                <h4 id="autostart-settings-title">{t("桌面设置")}</h4>
              </div>
              <div className="settings-toggle-row settings-select-row settings-theme-row">
                <span>
                  <strong>{t("外观模式")}</strong>
                  <small>{t("在侧栏手动切换会关闭「跟随系统」。")}</small>
                </span>
                <div className="settings-theme-options" role="radiogroup" aria-label={t("外观模式")}>
                  {([
                    ["light", Sun, t("浅色")],
                    ["dark", Moon, t("深色")],
                    ["system", Monitor, t("跟随系统")],
                  ] as const).map(([value, Icon, label]) => (
                    <label key={value}>
                      <input type="radio" name="theme" value={value} checked={theme === value}
                        disabled={saving} onChange={() => setThemeDraft(value)} />
                      {theme === value && (
                        <motion.span className="settings-theme-indicator" aria-hidden="true"
                          layoutId={reduceMotion ? undefined : `${titleId}-theme`}
                          transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }} />
                      )}
                      <Icon size={14} aria-hidden="true" />
                      {label}
                    </label>
                  ))}
                </div>
              </div>
              <label className="settings-toggle-row settings-select-row settings-language-row">
                <span>
                  <strong>{t("界面语言")}</strong>
                  <small>{t("选择界面显示语言，确认后将重新加载界面生效。")}</small>
                </span>
                <SettingsSelect
                  label={t("界面语言")}
                  disabled={saving}
                  value={languagePreference}
                  options={(["auto", "zh-CN", "en"] as const).map(value => ({ value, label: languageLabels[value] }))}
                  onChange={next => {
                    setLanguageError("");
                    setPendingLanguage(next);
                  }}
                />
              </label>
              {languageError && <p role="alert" className="settings-language-error">{languageError}</p>}
              <AutostartSettings disabled={saving} active={isOpen} />
            </section>

            <AcpIntegrationSettings disabled={saving} radius={{
              signedIn: radius?.configured === true && radius.authType === "oauth",
              start: !catalogBusy && radius?.methods.some(method => method.id === "oauth")
                ? () => oauthRef.current?.("radius") : undefined,
            }} />

            <UpdateSettings disabled={saving} />

            <StorageSettings key={dataPath} dataPath={dataPath} scrollRoot={sectionsRef} />
            </div>
          </div>

          {saveError && <p role="alert" className="settings-save-error">{localizeError(saveError)}</p>}
          <footer className="settings-modal-footer">
            <button type="button" className="settings-cancel-btn" disabled={saving} onClick={onClose}>
              {t("取消")}
            </button>
            <button type="button" className="primary save-config-btn" disabled={saving || catalogBusy} aria-busy={saving} onClick={() => void save()}>
              <Check size={14} />{t("保存")}
            </button>
          </footer>
        </div>
      </motion.section>
      <AnimatePresence>
        {pendingLanguage !== null && (
          <LazyConfirmModal
            key="language-confirmation"
            config={{
              title: t("切换语言并重启前端？"),
              message: t("将界面语言切换为「{0}」并重新加载前端。", languageLabels[pendingLanguage]),
              detail: t("尚未保存的设置和输入内容可能丢失。仅重新加载前端，不会重启后端或停止后台任务。"),
              confirmText: t("确认并重启前端"),
              icon: <RefreshCw size={18} />,
              onConfirm: () => {
                try {
                  restartFrontendWithLanguage(pendingLanguage);
                } catch {
                  setLanguageError(t("无法保存语言偏好，请检查浏览器是否允许本地存储后重试。"));
                }
              },
            }}
            onClose={() => setPendingLanguage(null)}
          />
        )}
      </AnimatePresence>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
});

SettingsModal.displayName = "SettingsModal";

export default SettingsModal;
