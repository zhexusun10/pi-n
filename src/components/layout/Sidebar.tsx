import { conversationTitle } from "../../features/conversation/domain/conversationTitle";
import { t } from "../../i18n";
import React, { useState } from "react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { Plus, Settings2, Moon, Sun, Trash2, Copy, Hash, Split, Forward, createLucideIcon, RotateCcw, Search, Pin, PinOff, Check, ChevronDown, FileDiff } from "lucide-react";
import { DEFAULT_PIN_DOT_COLOR, PIN_DOT_COLORS, type PinDotColor, type PlanMode, type ProjectItem, type WorkspaceDirectory } from "../../types";
import { readStorageString, STORAGE_KEYS, storedPinColor, writeStorageString } from "../../services/appStorage";
import { toggleDarkMode, useDarkMode, useThemePreference } from "../../services/displayPreferences";
import { AddWorkspaceButton } from "./AddWorkspaceButton";
import { SidebarFrame, type SidebarCollapse } from "./SidebarFrame";
import { CARD_GAP, CARD_HEIGHT, SIDEBAR_ICON_SIZE } from "./sidebarCardMetrics";
import { ProviderUsageRings } from "./ProviderUsageRings";
import type { RunIndicator } from "../../services/runIndicators";
import { groupSidebarRuns } from "../../features/conversation/sidebarGroups";
import { useConversationShortcut } from "../../hooks/useConversationShortcut";
import { useSidebarCardDrag } from "../../hooks/useSidebarCardDrag";
import { normalizeWorkspacePath, workspaceKey } from "../../services/workspaceConversations";
import { copyTextToClipboard } from "../../services/externalLink";
import { workspacePathDisplay } from "./workspacePathDisplay";
import { RunSelectionBar } from "./RunSelectionBar";
import { RunGroupHeading } from "./RunGroupHeading";
import { hasRunHeading, useSidebarRunWindow } from "./useSidebarRunWindow";
import { RunSectionAction } from "./RunSectionAction";
import { LazyNewSectionDialog } from "../modals/lazyDialogs";
import { ListChecks } from "lucide-react";
import { useSidebarPreview } from "./SidebarPreview";
import { WorkspaceHoverPreview } from "./WorkspaceHoverPreview";
import { RunHoverPreview } from "./RunHoverPreview";
import { ContextMenu, ContextMenuSubmenu, contextMenuAnchor, type ContextMenuAnchor } from "../ui/context-menu";
import { PiBrandMark, SIDEBAR_MARK_SIZE } from "../ui/PiBrandMark";
import { sidebarScrollbarProps } from "../ui/edgeScrollbar";
import type { ReadLocalStatus } from "../../hooks/useRepositoryStatus";
import { branchAheadBehind, useWorkspaceBranchStatus, type WorkspaceBranchState } from "../../hooks/useWorkspaceBranchStatus";
import { WorkspaceBranchMenuSection } from "./WorkspaceBranchMenuSection";
import { prefetchLocalChanges } from "../../services/localChanges";
import type { BranchRun } from "../ConversationBranches";

export { normalizeWorkspacePath } from "../../services/workspaceConversations";

const ArchiveDrawer = createLucideIcon("ArchiveDrawer", [
  ["rect", { x: "3", y: "5", width: "18", height: "14", rx: "2", key: "drawer" }],
  ["path", { d: "M10 10h4", key: "handle" }],
]);

// Match the previous CSS entrance while giving cards a real exit, so removing a
// workspace or conversation fades out before the list closes the gap.
const CARD_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];
// The entrance can snap into place; the removal cannot. The collapse moves the
// cards below, so it uses a gentler curve that spreads the same distance over
// more frames instead of clearing most of it in the first few.
const CARD_COLLAPSE_EASE: [number, number, number, number] = [0.25, 0.46, 0.45, 0.94];
const LIST_VIEW_EXIT_EASE: [number, number, number, number] = [0.4, 0, 1, 1];

// Directional fade+slide when toggling between active and archived lists.
// Pure horizontal transform inside overflow-x: hidden never alters vertical
// scrollHeight, avoiding transient scrollbar flashes.
const LIST_VIEW_VARIANTS = {
  enter: (direction: number) => ({
    opacity: 0,
    x: direction * 10,
  }),
  center: {
    opacity: 1,
    x: 0,
    transition: {
      duration: 0.18,
      ease: CARD_EASE,
    },
  },
  exit: (direction: number) => ({
    opacity: 0,
    x: direction * -10,
    transition: {
      duration: 0.12,
      ease: LIST_VIEW_EXIT_EASE,
    },
  }),
};

const RUN_LIST_VIEW_VARIANTS = {
  ...LIST_VIEW_VARIANTS,
  workspaceEnter: { opacity: 0.55 },
};

// AnimatePresence keeps an exiting card in the flow until its exit finishes, so
// the exit also closes the card's own box: height, padding, border and spacing
// shrink. Without that, the cards below hold their place for the whole exit and
// then snap upward the moment the card is removed, which reads as a jerk instead
// of a removal.
function cardExit(listGap: number) {
  return {
    opacity: 0,
    height: 0,
    minHeight: 0,
    paddingTop: 0,
    paddingBottom: 0,
    // Only the vertical box closes; the horizontal borders stay so the card's
    // content does not reflow sideways while it fades.
    borderTopWidth: 0,
    borderBottomWidth: 0,
    // A `gap` list keeps the space on both sides while the exiting card is still
    // mounted, so pull the trailing gap back out with a negative margin.
    marginBottom: listGap > 0 ? -listGap : 0,
    overflow: "hidden",
    // The card fades in place first and only then gives its space back. The
    // fading card is a clipping box: collapsing it while its label still has
    // visible alpha leaves the middle of the glyphs behind as a smudge inside a
    // card that already reads as gone, which looks like the text outliving the
    // card. No `y`/`scale` here either, so the removal is one motion (the space
    // closing) instead of the content drifting away from its own box.
    transition: {
      opacity: { duration: 0.13, ease: CARD_COLLAPSE_EASE },
      default: { duration: 0.18, ease: CARD_COLLAPSE_EASE, delay: 0.08 },
    },
  };
}

// Workspace cards use flex gap; conversation cards collapse their own margin.
const PROJECT_CARD_EXIT = cardExit(CARD_GAP);
const RUN_CARD_EXIT = cardExit(0);

type CardEntranceMode = "none" | "expand" | "placeholder" | "fade" | "fade-delayed" | "stagger";

// Matches the CSS overlay breakpoint below which the sidebar would otherwise
// take a large share of the width from the single-pane workbench.
const NARROW_SIDEBAR_QUERY = "(max-width: 720px)";

function initialCollapse(): SidebarCollapse {
  return typeof window !== "undefined" && window.matchMedia(NARROW_SIDEBAR_QUERY).matches ? "auto" : null;
}

function cardMotion(reduceMotion: boolean, listGap = 0) {
  if (reduceMotion) {
    return {
      initial: false as const,
      animate: { opacity: 1, y: 0 },
      exit: { opacity: 0 },
    };
  }
  return {
    initial: false as const,
    exit: listGap > 0 ? PROJECT_CARD_EXIT : RUN_CARD_EXIT,
  };
}

/**
 * Animate card entrance via WAAPI using the card's settled CSS box so newly
 * inserted cards open their vertical space smoothly (avoiding a 1-frame jump
 * of cards below, an empty-slot flash, or a transient scrollbar overflow) and
 * leave zero inline style overrides once finished.
 */
function useCardEntrance(
  ref: React.RefObject<HTMLButtonElement | null>,
  mode: CardEntranceMode,
  index: number,
  reduceMotion: boolean,
  listGap = 0,
  placeholderHeight?: number,
) {
  const isPresent = useIsPresent();
  const initialModeRef = React.useRef(mode);
  const initialIndexRef = React.useRef(index);
  const initialGapRef = React.useRef(listGap);
  const initialPlaceholderHeightRef = React.useRef(placeholderHeight);
  const animationsRef = React.useRef<Animation[]>([]);

  React.useLayoutEffect(() => {
    const el = ref.current;
    const entrance = initialModeRef.current;
    if (reduceMotion || entrance === "none" || !el || typeof el.animate !== "function") return;

    const animations: Animation[] = [];
    if (entrance === "stagger") {
      const anim = el.animate(
        [
          { opacity: 0 },
          { opacity: 1 },
        ],
        {
          duration: 200,
          delay: Math.min(initialIndexRef.current, 6) * 18,
          easing: "cubic-bezier(0.16, 1, 0.3, 1)",
          fill: "backwards",
        },
      );
      animations.push(anim);
    } else if (entrance === "fade" || entrance === "fade-delayed") {
      const anim = el.animate(
        [{ opacity: 0 }, { opacity: 1 }],
        {
          duration: entrance === "fade-delayed" ? 160 : 180,
          delay: entrance === "fade-delayed" ? 35 : 0,
          easing: "cubic-bezier(0.16, 1, 0.3, 1)",
          fill: "backwards",
        },
      );
      animations.push(anim);
    } else {
      const cs = getComputedStyle(el);
      const targetHeight = el.getBoundingClientRect().height;
      const targetMinHeight = parseFloat(cs.minHeight) || 0;
      const targetPadTop = parseFloat(cs.paddingTop) || 0;
      const targetPadBottom = parseFloat(cs.paddingBottom) || 0;
      const targetBorderTop = parseFloat(cs.borderTopWidth) || 0;
      const targetBorderBottom = parseFloat(cs.borderBottomWidth) || 0;
      const targetMarginBottom = parseFloat(cs.marginBottom) || 0;
      const gap = initialGapRef.current;
      const fromPlaceholder = entrance === "placeholder";
      const startHeight = fromPlaceholder
        ? Math.min(initialPlaceholderHeightRef.current ?? targetHeight, targetHeight)
        : 0;

      el.style.overflow = "hidden";
      const boxAnim = el.animate(
        [
          fromPlaceholder
            ? {
                height: `${startHeight}px`,
                minHeight: "0px",
              }
            : {
                height: "0px",
                minHeight: "0px",
                paddingTop: "0px",
                paddingBottom: "0px",
                borderTopWidth: "0px",
                borderBottomWidth: "0px",
                marginBottom: `${gap > 0 ? -gap : 0}px`,
              },
          {
            height: `${targetHeight}px`,
            minHeight: `${targetMinHeight}px`,
            paddingTop: `${targetPadTop}px`,
            paddingBottom: `${targetPadBottom}px`,
            borderTopWidth: `${targetBorderTop}px`,
            borderBottomWidth: `${targetBorderBottom}px`,
            marginBottom: `${targetMarginBottom}px`,
          },
        ],
        {
          duration: fromPlaceholder ? 200 : 220,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        },
      );
      const clearOverflow = () => {
        if (el.style.overflow === "hidden") el.style.overflow = "";
      };
      boxAnim.onfinish = clearOverflow;
      boxAnim.oncancel = clearOverflow;

      const opacityAnim = el.animate(
        [{ opacity: 0 }, { opacity: 1 }],
        {
          duration: 160,
          delay: fromPlaceholder ? 20 : 45,
          easing: "cubic-bezier(0.16, 1, 0.3, 1)",
          fill: "backwards",
        },
      );
      animations.push(boxAnim, opacityAnim);
    }

    animationsRef.current = animations;
    return () => {
      for (const anim of animations) anim.cancel();
      animationsRef.current = [];
      if (el.style.overflow === "hidden") el.style.overflow = "";
    };
  }, [reduceMotion, ref]);

  React.useLayoutEffect(() => {
    if (isPresent) return;
    const el = ref.current;
    const animations = animationsRef.current;
    if (!el || animations.length === 0) return;
    for (const anim of animations) {
      if (anim.playState === "running") {
        try {
          if (el.isConnected) anim.commitStyles();
        } catch {
          // Ignore commit errors if the element is detached before exit settles.
        }
      }
      anim.cancel();
    }
    animationsRef.current = [];
    if (el.style.overflow === "hidden") el.style.overflow = "";
  }, [isPresent, ref]);
}

function localMidnight(date = new Date()) {
  return date.setHours(0, 0, 0, 0);
}

function useTodayStart() {
  const [today, setToday] = useState(localMidnight);
  React.useEffect(() => {
    const sync = () => setToday(localMidnight());
    const nextDay = new Date(today);
    nextDay.setDate(nextDay.getDate() + 1);
    const timer = window.setTimeout(sync, Math.max(0, nextDay.getTime() - Date.now()));
    window.addEventListener("focus", sync);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", sync); };
  }, [today]);
  return today;
}

function PinColorLabel({ color }: { color: PinDotColor }) {
  const dark = useDarkMode();
  switch (color) {
    case "accent": return t("宝蓝");
    case "black": return dark ? t("浅灰色") : t("黑色");
    case "coral": return t("珊瑚红");
    case "blue": return t("蓝色");
    case "yellow": return t("黄色");
  }
}

const WorkspaceItem: React.FC<{
  project: ProjectItem;
  workspaceId: string;
  index: number;
  reduceMotion: boolean;
  entranceMode: CardEntranceMode;
  placeholderHeight?: number;
  activeBranch: WorkspaceBranchState | null;
  previewEnabled: boolean;
  menuOpen: boolean;
  onClick: () => void;
  onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onContextMenu: (event: React.MouseEvent<HTMLButtonElement> | React.KeyboardEvent<HTMLButtonElement>) => void;
  children: React.ReactNode;
}> = ({
  project,
  workspaceId,
  index,
  reduceMotion,
  entranceMode,
  placeholderHeight,
  activeBranch,
  previewEnabled,
  menuOpen,
  onClick,
  onPointerDown,
  onContextMenu,
  children,
}) => {
  const ref = React.useRef<HTMLButtonElement | null>(null);
  useCardEntrance(ref, entranceMode, index, reduceMotion, CARD_GAP, placeholderHeight);
  const isPresent = useIsPresent();
  const { preview, trigger } = useSidebarPreview(previewEnabled && isPresent, onPointerDown);
  return (
    <>
      <motion.button
        ref={ref}
        type="button"
        aria-label={`${project.name}\n${workspacePathDisplay(project.path)}`}
        aria-current={activeBranch ? "true" : undefined}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        data-workspace-key={workspaceId}
        className={`project-workspace-item ${activeBranch ? "active" : ""}`}
        onClick={onClick}
        {...trigger}
        onContextMenu={onContextMenu}
        onKeyDown={onContextMenu}
        {...cardMotion(reduceMotion, CARD_GAP)}
      >
        {children}
      </motion.button>
      {preview && <WorkspaceHoverPreview {...preview} key={project.path} repository={project.path}
        activeBranch={activeBranch} />}
    </>
  );
};

const RunTitle = React.memo(function RunTitle({ id, text, mode, working }: { id: string; text?: string; mode?: PlanMode; working: boolean }) {
  const label = React.useMemo(() => conversationTitle(id, text, mode), [id, text, mode]);
  return <span className="run-title-slot">
    <span key={working ? "active" : "idle"} className={`run-title-text ${text === undefined ? "is-resolving" : ""}`}>
      {label}
    </span>
  </span>;
});

type RunLight = "working" | "unread" | undefined;

// Pinning keeps the solid dot after reading and sets its color, even while working.
const RunStatus = React.memo(function RunStatus({ pinColor, light, hookTarget, reduceMotion }: {
  pinColor?: PinDotColor;
  light: RunLight;
  hookTarget: boolean;
  reduceMotion: boolean;
}) {
  const showMarker = !!pinColor || !!light;
  const marker = light === "working" ? "running-pulse" : light === "unread" ? "is-unread" : "is-idle";
  const slideClock = hookTarget && !reduceMotion;
  const pinTransition = { duration: pinColor && !reduceMotion ? 0.2 : 0, ease: CARD_EASE };
  const dotTransition = { duration: 0.16, ease: CARD_COLLAPSE_EASE };
  const enterPulse = light === "working" && !pinColor && !hookTarget && !reduceMotion;
  const enterTransition = slideClock ? { duration: 0.16, delay: 0.05, ease: CARD_EASE }
    : enterPulse ? dotTransition : pinTransition;
  const exitTransition = light === "unread" && !reduceMotion
    ? dotTransition
    : hookTarget ? { duration: 0 } : pinTransition;
  const dot = (
    <AnimatePresence initial={enterPulse}>
      {showMarker && (
        <motion.span
          key="run-dot"
          className="run-dot-slot"
          aria-hidden="true"
          initial={enterTransition.duration ? { opacity: 0, scale: 0 } : false}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0, transition: exitTransition }}
          transition={enterTransition}
        >
          <span
            className={`run-dot ${marker}${pinColor ? ` run-pin-dot is-color-${pinColor}` : ""}`}
            data-pin-color={pinColor}
          >
            {light !== "working" && (
              <svg width={SIDEBAR_ICON_SIZE} height={SIDEBAR_ICON_SIZE} aria-hidden="true">
                <circle cx="50%" cy="50%" r="4" fill="currentColor" />
              </svg>
            )}
          </span>
        </motion.span>
      )}
    </AnimatePresence>
  );
  if (!hookTarget) return dot;
  return (
    <span className="run-hook-status">
      <svg width="15" height="15" viewBox="0 0 14 14" fill="none" stroke="currentColor"
        strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={t("由 Ambient Hook 触发")}>
        <circle cx="7" cy="7" r="6" />
        <path d="M7 3.5V7l-1.65 1.65" />
      </svg>
      {dot}
    </span>
  );
});

/**
 * Conversation card. The caller keys it by a stable card key so adopting a
 * durable Run ID after the provisional card reuses the same node instead of
 * remounting it (which would replay the entrance and exit animations).
 */
const RunItem: React.FC<{
  runId: string;
  index: number;
  reduceMotion: boolean;
  entranceMode: CardEntranceMode;
  pinColor?: PinDotColor;
  light: RunLight;
  className?: string;
  onClick: () => void;
  onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onContextMenu: (event: React.MouseEvent<HTMLButtonElement> | React.KeyboardEvent<HTMLButtonElement>) => void;
  selected: boolean;
  checked?: boolean;
  canOpenMenu: boolean;
  disabled: boolean;
  busy: boolean;
  menuOpen: boolean;
  previewEnabled: boolean;
  provisionalPrompt?: string;
  children: React.ReactNode;
}> = ({ runId, index, reduceMotion, entranceMode, pinColor, light, className = "", onClick, onPointerDown, onContextMenu, selected, checked, canOpenMenu, disabled, busy, menuOpen, previewEnabled, provisionalPrompt, children }) => {
  const ref = React.useRef<HTMLButtonElement | null>(null);
  const isPresent = useIsPresent();
  const { preview, trigger } = useSidebarPreview(previewEnabled && isPresent, onPointerDown);
  useCardEntrance(ref, entranceMode, index, reduceMotion, 0);
  return (
    <>
      <motion.button
        ref={ref}
        type="button"
        aria-current={selected ? "true" : undefined}
        aria-description={light === "working" ? t("工作中") : light === "unread" ? t("未读") : undefined}
        disabled={disabled}
        aria-pressed={checked}
        aria-busy={busy}
        inert={!isPresent}
        aria-haspopup={canOpenMenu ? "menu" : undefined}
        aria-expanded={canOpenMenu ? menuOpen : undefined}
        data-run-id={runId}
        data-run-index={index}
        data-pinned={pinColor ? "true" : undefined}
        data-pin-color={pinColor}
        className={`run-item ${className}`.trim()}
        onClick={onClick}
        {...trigger}
        onContextMenu={onContextMenu}
        onKeyDown={onContextMenu}
        {...cardMotion(reduceMotion)}
      >
        {children}
      </motion.button>
      {preview && <RunHoverPreview {...preview} key={runId} runId={runId} provisionalPrompt={provisionalPrompt} />}
    </>
  );
};

interface SidebarProps {
  projects: ProjectItem[];
  activeRepo: string;
  readLocalStatus: ReadLocalStatus;
  onSelectProject: (proj: ProjectItem) => void;
  onOpenLocalChanges: (project: ProjectItem) => void;
  onOpenProject: (directory?: WorkspaceDirectory) => void;
  onRemoveProject: (project: ProjectItem) => void;
  onArchiveProject: (project: ProjectItem) => void;
  onUnarchiveProject: (project: ProjectItem) => void;
  onReorderProjects?: (visibleProjectPaths: string[], fromIndex: number, toIndex: number) => void;
  openedProjectSeq?: number;
  runs: string[];
  archivedRunIds?: ReadonlySet<string>;
  hookAuthors?: ReadonlySet<string>;
  hookTargets?: ReadonlySet<string>;
  hasProjectHooks?: boolean;
  pinnedRuns?: Readonly<Record<string, PinDotColor>>;
  runSections: Readonly<Record<string, string>>;
  workspaceSections?: readonly string[];
  collapsedGroups?: readonly string[];
  onMoveToSection: (ids: string[], name: string | null) => void;
  onDeleteSection: (name: string) => void;
  onSetGroupCollapsed: (key: string, collapsed: boolean) => void;
  currentRunId: string;
  runIndicators: Record<string, RunIndicator>;
  onLoadRun: (runId: string) => void;
  onCopyRunPrompt: (runId: string, provisionalPrompt?: string) => void;
  onBranchRun?: BranchRun;
  allowCompileBranch: boolean;
  onCancelPendingPromptCopy: () => void;
  onPinRun?: (runId: string, color: PinDotColor) => void;
  onUnpinRun?: (runId: string) => void;
  onReorderRuns?: (visibleRunIds: string[], fromIndex: number, toIndex: number) => void;
  onArchiveRun: (runId: string) => void;
  onUnarchiveRun: (runId: string) => void;
  onDeleteRun: (runId: string) => void;
  onDeleteRuns: (ids: string[], confirmed: () => void) => void;
  onNewConversation: () => void;
  onOpenSearch?: () => void;
  onManageHooks?: () => void;
  onOpenSettings: () => void;
  hasUpdateAvailable?: boolean;
  runLabels?: Record<string, string>;
  runModes?: Record<string, PlanMode>;
  runUpdatedAt?: Record<string, number>;
  runCardKeys?: Record<string, string>;
  initialRunIds?: readonly string[];
  isReady?: boolean;
  isOpeningProject?: boolean;
  loadingRunId?: string | null;
}

// The end marker stays mounted when virtualized cards or entire sections change.
function observeRunsEnd(end: HTMLDivElement | null) {
  const list = end?.parentElement;
  if (!end || !list) return;
  const observer = new IntersectionObserver(([entry]) => {
    list.toggleAttribute("data-more-below", !entry.isIntersecting);
  }, { root: list, rootMargin: "0px 0px 1px" });
  observer.observe(end);
  return () => observer.disconnect();
}

function ThemeButton() {
  const dark = useDarkMode();
  const label = dark ? t("切换到浅色模式") : t("切换到深色模式");
  const description = useThemePreference() === "system" ? t("当前跟随系统") : undefined;
  const Icon = dark ? Moon : Sun;
  return (
    <button type="button" className="sidebar-theme-btn" onClick={toggleDarkMode} aria-label={label} aria-description={description}>
      <Icon size={SIDEBAR_ICON_SIZE} aria-hidden="true" />
    </button>
  );
}

function SidebarSectionHeader({
  title, className, folded, listId, toggleLabel, onToggle, children, addAction,
}: {
  title: string;
  className: string;
  folded: boolean;
  listId: string;
  toggleLabel: string;
  onToggle: () => void;
  children: React.ReactNode;
  addAction: React.ReactNode;
}) {
  return (
    <div className={`nav-section ${className}`}>
      <div className="sidebar-section-main">
        <div className={`sidebar-section-heading${folded ? " is-folded" : ""}`}>
          <span className="sidebar-section-title">{title}</span>
          <div className="section-actions">
            <button
              type="button"
              className="sidebar-list-toggle icon-tiny-btn"
              aria-label={toggleLabel}
              aria-expanded={!folded}
              aria-controls={listId}
              onClick={onToggle}
            >
              <ChevronDown size={16} aria-hidden="true" />
            </button>
            {!folded && children}
          </div>
        </div>
      </div>
      {addAction}
    </div>
  );
}

export const Sidebar: React.FC<SidebarProps> = React.memo(({
  projects,
  activeRepo,
  readLocalStatus,
  onSelectProject,
  onOpenLocalChanges,
  onOpenProject,
  onRemoveProject,
  onArchiveProject,
  onUnarchiveProject,
  onReorderProjects,
  openedProjectSeq = 0,
  runs,
  archivedRunIds,
  hookAuthors,
  hookTargets,
  hasProjectHooks,
  pinnedRuns = {},
  runSections,
  workspaceSections,
  collapsedGroups,
  onMoveToSection,
  onDeleteSection,
  onSetGroupCollapsed,
  currentRunId,
  runIndicators,
  onLoadRun,
  onCopyRunPrompt,
  onBranchRun,
  allowCompileBranch,
  onCancelPendingPromptCopy,
  onPinRun,
  onUnpinRun,
  onReorderRuns,
  onArchiveRun,
  onUnarchiveRun,
  onDeleteRun,
  onDeleteRuns,
  onNewConversation,
  onOpenSearch,
  onManageHooks,
  onOpenSettings,
  hasUpdateAvailable = false,
  runLabels = {},
  runModes = {},
  runUpdatedAt = {},
  runCardKeys = {},
  initialRunIds = [],
  isReady = true,
  isOpeningProject = false,
  loadingRunId = null,
}) => {
  // Remember the user's width, but keep collapsing session-local.
  const [collapse, setCollapse] = useState(initialCollapse);
  const isCollapsed = collapse !== null;
  const [projectsCollapsed, setProjectsCollapsed] = useState(() => readStorageString(STORAGE_KEYS.sidebarProjectsCollapsed) === "true");
  const [runsCollapsed, setRunsCollapsed] = useState(() => readStorageString(STORAGE_KEYS.sidebarRunsCollapsed) === "true");
  const projectsListId = React.useId();
  const runsListId = React.useId();
  const [showArchivedProjects, setShowArchivedProjects] = useState(false);
  const [archivedRunsWorkspace, setArchivedRunsWorkspace] = useState<string | null>(null);
  const [lastPinColor, setLastPinColor] = useState(() =>
    storedPinColor(readStorageString(STORAGE_KEYS.lastPinColor)) ?? DEFAULT_PIN_DOT_COLOR);
  const toggleCollapsed = React.useCallback(() => {
    setCollapse(previous => previous ? null : "manual");
    setProjectContextMenu(null);
    setRunContextMenu(null);
  }, []);

  const [projectContextMenu, setProjectContextMenu] = useState<(ContextMenuAnchor & { project: ProjectItem }) | null>(null);
  const [runContextMenu, setRunContextMenu] = useState<(ContextMenuAnchor & { runId: string; provisionalPrompt?: string }) | null>(null);
  const reduceMotion = useReducedMotion() ?? false;
  const [projectExitActive, setProjectExitActive] = useState(false);
  const projectsListRef = React.useRef<HTMLDivElement | null>(null);
  const runsListRef = React.useRef<HTMLDivElement | null>(null);
  const projectsPlaceholderRef = React.useRef<HTMLDivElement | null>(null);
  const projectsPlaceholderHeightRef = React.useRef<number>(34);
  const activeRepoKey = React.useMemo(() => workspaceKey(activeRepo), [activeRepo]);
  const showArchivedRuns = archivedRunsWorkspace === activeRepoKey;

  const visibleProjects = React.useMemo(
    () => projects.filter((project) => Boolean(project.archived) === showArchivedProjects)
      .map(project => ({ project, key: workspaceKey(project.path) })),
    [projects, showArchivedProjects],
  );
  // Wait for bootstrap to restore the active workspace before fetching its upstream.
  const activeBranch = useWorkspaceBranchStatus(isReady && activeRepo ? activeRepo : null, readLocalStatus);
  const refreshBranch = activeBranch.refreshLocal;
  const visibleProjectKeys = React.useMemo(() => new Set(visibleProjects.map(({ key }) => key)), [visibleProjects]);
  const today = useTodayStart();
  const { groups: runGroups, sectionNames, total: runCount } = React.useMemo(() => groupSidebarRuns({
    runs, archivedRunIds, showArchivedRuns, hookAuthors, hasProjectHooks, pinnedRuns, runSections, workspaceSections,
    collapsedGroups, runCardKeys, runUpdatedAt, today,
  }), [runs, archivedRunIds, showArchivedRuns, hookAuthors, hasProjectHooks, pinnedRuns, runSections, workspaceSections,
    collapsedGroups, runCardKeys, runUpdatedAt, today]);
  const visibleRuns = React.useMemo(() => runGroups.flatMap(group => group.ids), [runGroups]);

  const [newSectionIds, setNewSectionIds] = useState<string[] | null>(null);
  React.useLayoutEffect(() => { setNewSectionIds(null); }, [activeRepoKey, showArchivedRuns]);
  const [selection, setSelection] = useState<Set<string> | null>(null);
  React.useLayoutEffect(() => { setSelection(null); }, [activeRepoKey, showArchivedRuns, isCollapsed, runsCollapsed]);
  const selecting = selection !== null;
  React.useLayoutEffect(() => {
    // The header button disappears in selection mode. Keep keyboard focus in the list.
    if (selecting && document.activeElement === document.body) {
      runsListRef.current?.querySelector<HTMLButtonElement>('.run-item:not(:disabled)')?.focus({ preventScroll: true });
    }
  }, [selecting]);
  const selectableIds = React.useMemo(() => visibleRuns.filter(id => !id.startsWith("pending-")), [visibleRuns]);
  const selectedIds = selection ? selectableIds.filter(id => selection.has(id)) : [];
  const beginSelection = () => {
    runDrag.cancelDrag();
    setProjectContextMenu(null);
    setRunContextMenu(null);
    setSelection(new Set());
  };
  const toggleSelection = (id: string) => setSelection(prev => {
    if (!prev || id.startsWith("pending-")) return prev;
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const moveToSection = (ids: string[], name: string | null) => {
    onMoveToSection(ids, name);
    setNewSectionIds(null);
    setSelection(null);
  };
  const sectionAction = (ids: string[], toolbar = false) => (
    <RunSectionAction toolbar={toolbar} names={sectionNames} ids={ids} runSections={runSections}
      onCreate={setNewSectionIds} onMove={moveToSection} />
  );

  const skipNextRunReorderAnimRef = React.useRef(false);

  const projectDrag = useSidebarCardDrag({
    listRef: projectsListRef,
    viewSelector: ".projects-list-view",
    cardSelector: ".project-workspace-item",
    reduceMotion,
    onDragStart: () => {
      setProjectContextMenu(null);
      setRunContextMenu(null);
    },
    onCommit: (fromIndex, toIndex) => {
      onReorderProjects?.(visibleProjects.map(({ project }) => project.path), fromIndex, toIndex);
    },
  });

  // Folding must not switch the AnimatePresence wrapper and remount the focused heading.
  const runWindow = useSidebarRunWindow(runsListRef, runGroups, isReady ? runCount : 0, runCardKeys);
  const windowTops = runWindow?.tops;
  const runDrag = useSidebarCardDrag({
    listRef: runsListRef,
    windowed: runWindow,
    viewSelector: ".runs-list-view",
    cardSelector: ".run-item[data-run-id]:not([inert])",
    reduceMotion,
    onDragStart: () => {
      setProjectContextMenu(null);
      setRunContextMenu(null);
    },
    onCommit: (fromIndex, toIndex) => {
      const group = runGroups.find(({ start, ids }) => fromIndex >= start && fromIndex < start + ids.length);
      if (!group) return;
      skipNextRunReorderAnimRef.current = true;
      onReorderRuns?.(group.ids, fromIndex - group.start, toIndex - group.start);
    },
  });

  const visibleRunOrder = React.useMemo(
    () => isReady ? visibleRuns.map(id => runCardKeys[id] ?? id) : [],
    [isReady, visibleRuns, runCardKeys],
  );
  const visibleRunKeys = React.useMemo(() => new Set(visibleRunOrder), [visibleRunOrder]);
  const previousProjectsStateRef = React.useRef({ showArchived: showArchivedProjects, keys: visibleProjectKeys });
  const previousRunsStateRef = React.useRef({
    activeRepo: activeRepoKey,
    showArchived: showArchivedRuns,
    wasReady: isReady,
    keys: visibleRunKeys,
    order: visibleRunOrder,
    groups: runGroups,
  });
  const previousRunTopsRef = React.useRef<Map<string, number>>(new Map());
  const runReorderAnimationsRef = React.useRef<Animation[]>([]);
  // The caller may remember current cache IDs solely for motion. Cards still
  // render only from the authoritative runs prop after bootstrap.
  const restoredKeysRef = React.useRef<{ projects: Set<string>; runs: Set<string> } | null>(null);
  if (restoredKeysRef.current === null) {
    restoredKeysRef.current = {
      projects: new Set(visibleProjectKeys),
      runs: new Set([...initialRunIds.map(id => runCardKeys[id] ?? id), ...visibleRunOrder]),
    };
  }
  const restoredProjectKeys = restoredKeysRef.current.projects;
  const restoredRunKeys = restoredKeysRef.current.runs;

  React.useEffect(() => {
    writeStorageString(STORAGE_KEYS.sidebarProjectsCollapsed, String(projectsCollapsed));
  }, [projectsCollapsed]);
  React.useEffect(() => {
    writeStorageString(STORAGE_KEYS.sidebarRunsCollapsed, String(runsCollapsed));
  }, [runsCollapsed]);

  const lastOpenedProjectSeqRef = React.useRef(openedProjectSeq);
  React.useEffect(() => {
    if (openedProjectSeq === lastOpenedProjectSeqRef.current) return;
    lastOpenedProjectSeqRef.current = openedProjectSeq;
    setProjectsCollapsed(false);
    setShowArchivedProjects(false);
    setProjectContextMenu(null);
    // Reopening the same path doesn't restart the branch-status effect.
    refreshBranch();
  }, [openedProjectSeq, refreshBranch]);

  const lastActiveRepoRef = React.useRef(activeRepoKey);
  React.useEffect(() => {
    if (activeRepoKey === lastActiveRepoRef.current) return;
    lastActiveRepoRef.current = activeRepoKey;
    setArchivedRunsWorkspace(null);
    setRunContextMenu(null);
  }, [activeRepoKey]);

  const previousPendingRunsRef = React.useRef<Set<string> | null>(null);
  React.useEffect(() => {
    const nextPending = new Set(runs.filter(id => id.startsWith("pending-")));
    const previous = previousPendingRunsRef.current;
    const addedPending = previous && [...nextPending].some(id => !previous.has(id));
    previousPendingRunsRef.current = nextPending;
    if (addedPending) {
      setRunsCollapsed(false);
      onSetGroupCollapsed("今天", false);
      setArchivedRunsWorkspace(null);
      setRunContextMenu(null);
    }
  }, [runs, onSetGroupCollapsed]);

  const toggleProjectsCollapsed = () => {
    setProjectsCollapsed(prev => !prev);
    setProjectContextMenu(null);
  };

  const toggleArchivedProjects = () => {
    setProjectsCollapsed(false);
    setProjectContextMenu(null);
    setRunContextMenu(null);
    setShowArchivedProjects((prev) => !prev);
    if (projectsListRef.current) projectsListRef.current.scrollTop = 0;
  };

  const toggleRunsCollapsed = () => {
    setRunsCollapsed(prev => !prev);
    setRunContextMenu(null);
  };

  const toggleArchivedRuns = () => {
    setRunsCollapsed(false);
    setProjectContextMenu(null);
    setRunContextMenu(null);
    setArchivedRunsWorkspace(prev => prev === activeRepoKey ? null : activeRepoKey);
    if (runsListRef.current) runsListRef.current.scrollTop = 0;
  };

  const closeDrawer = () => {
    if (initialCollapse() === "auto") setCollapse("auto");
  };

  const startConversation = () => {
    closeDrawer();
    setRunContextMenu(null);
    setArchivedRunsWorkspace(null);
    setSelection(null);
    onNewConversation();
  };
  useConversationShortcut("n", startConversation);

  React.useLayoutEffect(() => {
    const nextKeys = visibleProjectKeys;
    const prev = previousProjectsStateRef.current;
    if (prev.showArchived === showArchivedProjects) {
      const removed = [...prev.keys].some(key => !nextKeys.has(key));
      if (!reduceMotion && removed) setProjectExitActive(true);
      for (const key of prev.keys) {
        if (!nextKeys.has(key)) restoredProjectKeys.delete(key);
      }
    } else {
      setProjectExitActive(false);
    }
    if (visibleProjects.length === 0 && projectsPlaceholderRef.current) {
      const measured = projectsPlaceholderRef.current.getBoundingClientRect().height;
      if (measured > 0) projectsPlaceholderHeightRef.current = measured;
    }
    previousProjectsStateRef.current = {
      showArchived: showArchivedProjects,
      keys: nextKeys,
    };
    projectDrag.flushDropSettle();
  }, [visibleProjectKeys, showArchivedProjects, reduceMotion, restoredProjectKeys, projectDrag.flushDropSettle]);

  React.useLayoutEffect(() => {
    const nextOrder = visibleRunOrder;
    const nextKeys = visibleRunKeys;
    const prev = previousRunsStateRef.current;
    const sameList = isReady && prev.wasReady && prev.activeRepo === activeRepoKey && prev.showArchived === showArchivedRuns;

    const measureCardTops = () => {
      const list = runsListRef.current;
      const tops = new Map<string, number>();
      if (!list || reduceMotion) return tops;
      if (windowTops) {
        return windowTops;
      }
      const view = list.querySelector<HTMLElement>(".runs-list-view") ?? list;
      const cards = view.querySelectorAll<HTMLButtonElement>(".run-item[data-run-id]");
      for (const card of cards) {
        const id = card.dataset.runId;
        if (!id) continue;
        const cardKey = runCardKeys[id] ?? id;
        const top = card.offsetParent === view ? card.offsetTop : card.offsetTop - view.offsetTop;
        tops.set(cardKey, top);
      }
      return tops;
    };

    if (sameList) {
      for (const key of prev.keys) {
        if (!nextKeys.has(key)) restoredRunKeys.delete(key);
      }
    }

    const sameCards = sameList &&
      prev.order.length === nextOrder.length &&
      prev.keys.size === nextKeys.size &&
      nextOrder.every((key) => prev.keys.has(key));
    const isPureReorder = sameCards && nextOrder.some((key, index) => key !== prev.order[index]);
    // Pinning or unpinning can move cards just by adding, removing or shifting
    // a heading, even when the flattened card order is identical.
    const changedHeadings = runGroups.map(({ key, start }, i) =>
      key !== prev.groups[i]?.key || start !== prev.groups[i]?.start);
    const isRegroup = sameCards && (prev.groups.length !== runGroups.length || changedHeadings.some(Boolean));

    const isPureInsertion = sameList &&
      prev.order.length > 0 &&
      nextOrder.length > prev.order.length &&
      prev.order.every((key) => nextKeys.has(key));

    if (skipNextRunReorderAnimRef.current) {
      skipNextRunReorderAnimRef.current = false;
      for (const anim of runReorderAnimationsRef.current) anim.cancel();
      runReorderAnimationsRef.current = [];
      previousRunTopsRef.current = isReady ? measureCardTops() : new Map();
      runDrag.flushDropSettle();
    } else if (isPureReorder || isRegroup || isPureInsertion) {
      for (const anim of runReorderAnimationsRef.current) anim.cancel();
      runReorderAnimationsRef.current = [];
      const list = runsListRef.current;
      const scrollTop = list?.scrollTop ?? 0;
      const firstChanged = nextOrder[0] !== prev.order[0];
      const nextTops = measureCardTops();

      if (!reduceMotion && list) {
        const listHeight = list.clientHeight;
        const view = list.querySelector<HTMLElement>(".runs-list-view") ?? list;
        let promotedKey: string | null = null;
        if (isPureReorder) {
          if (firstChanged) {
            promotedKey = nextOrder[0];
          } else {
            const prevIndexByKey = new Map(prev.order.map((key, idx) => [key, idx]));
            let bestGain = 0;
            for (let idx = 0; idx < nextOrder.length; idx++) {
              const key = nextOrder[idx];
              const gain = (prevIndexByKey.get(key) ?? idx) - idx;
              if (gain > bestGain) {
                bestGain = gain;
                promotedKey = key;
              }
            }
          }
        }
        const animations: Animation[] = [];
        if (isRegroup) {
          // A new heading slot can still be occupied by a card sliding out of it.
          view.querySelectorAll<HTMLElement>(".run-group-heading").forEach((heading, i) => {
            if (!changedHeadings[i] || typeof heading.animate !== "function") return;
            animations.push(heading.animate([{ opacity: 0 }, { opacity: 1 }], {
              delay: 80, duration: 140, fill: "backwards",
            }));
          });
        }
        for (const card of view.querySelectorAll<HTMLButtonElement>(".run-item[data-run-id]")) {
          const id = card.dataset.runId;
          if (!id || typeof card.animate !== "function") continue;
          const cardKey = runCardKeys[id] ?? id;
          const oldTop = previousRunTopsRef.current.get(cardKey);
          const newTop = nextTops.get(cardKey);
          if (oldTop === undefined || newTop === undefined) continue;
          const oldVisualY = oldTop - scrollTop;
          const newVisualY = newTop - scrollTop;
          const cardHeight = windowTops ? CARD_HEIGHT : card.offsetHeight || CARD_HEIGHT;
          if (listHeight > 0 && (oldVisualY + cardHeight < 0 || oldVisualY > listHeight) &&
            (newVisualY + cardHeight < 0 || newVisualY > listHeight)) {
            continue;
          }
          let deltaY = oldTop - newTop;
          if (Math.abs(deltaY) < 0.5) continue;
          if (listHeight > 0) deltaY = Math.max(-listHeight, Math.min(listHeight, deltaY));
          const isPromoted = cardKey === promotedKey;
          const anim = card.animate(
            [
              isPromoted ? { transform: `translateY(${deltaY}px)`, zIndex: 1 } : { transform: `translateY(${deltaY}px)` },
              isPromoted ? { transform: "translateY(0px)", zIndex: 1 } : { transform: "translateY(0px)" },
            ],
            {
              duration: 220,
              easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            },
          );
          animations.push(anim);
        }
        runReorderAnimationsRef.current = animations;
      }
      previousRunTopsRef.current = nextTops;
    } else if (!sameCards || !previousRunTopsRef.current.size) {
      previousRunTopsRef.current = isReady ? measureCardTops() : new Map();
    }

    previousRunsStateRef.current = {
      activeRepo: activeRepoKey,
      showArchived: showArchivedRuns,
      wasReady: isReady,
      keys: nextKeys,
      order: nextOrder,
      groups: runGroups,
    };
  }, [activeRepoKey, showArchivedRuns, isReady, visibleRunOrder, visibleRunKeys, runGroups, runCardKeys, windowTops, restoredRunKeys, reduceMotion, runDrag.flushDropSettle]);

  React.useEffect(() => () => {
    for (const anim of runReorderAnimationsRef.current) anim.cancel();
    runReorderAnimationsRef.current = [];
  }, []);

  React.useEffect(() => {
    const query = window.matchMedia(NARROW_SIDEBAR_QUERY);
    const sync = (narrow: boolean) => {
      // Only undo a collapse we caused by resizing; a user's manual choice wins.
      setCollapse(previous => previous === "manual" ? previous : narrow ? "auto" : null);
    };
    sync(query.matches);
    const handleChange = (event: MediaQueryListEvent) => sync(event.matches);
    query.addEventListener("change", handleChange);
    return () => query.removeEventListener("change", handleChange);
  }, []);

  const prevProjectsState = previousProjectsStateRef.current;
  const isProjectViewSwitch = prevProjectsState.showArchived !== showArchivedProjects;
  const projectCards = visibleProjects.map(({ project: proj, key }, index) => {
    const isActive = activeRepoKey === key;
    // Only show live branch data for the active workspace.
    const live = isActive ? activeBranch.status : null;
    const branchName = live?.branch ?? live?.commit;
    const detail = live && branchName ? branchAheadBehind(live) : null;
    const isNewProject = !isProjectViewSwitch && !restoredProjectKeys.has(key) && !prevProjectsState.keys.has(key);
    let entranceMode: CardEntranceMode = "none";
    if (!reduceMotion && isNewProject) {
      if (prevProjectsState.keys.size > 0) entranceMode = "expand";
      else if (visibleProjects.length === 1) entranceMode = "placeholder";
      else entranceMode = "stagger";
    }
    const openMenu = (event: React.MouseEvent<HTMLButtonElement> | React.KeyboardEvent<HTMLButtonElement>) => {
      const anchor = contextMenuAnchor(event);
      if (!anchor) return;
      setRunContextMenu(null);
      setProjectContextMenu({ ...anchor, project: proj });
      if (isActive) refreshBranch();
    };
    return (
      <WorkspaceItem
        key={key}
        project={proj}
        workspaceId={key}
        index={index}
        reduceMotion={reduceMotion}
        entranceMode={entranceMode}
        placeholderHeight={projectsPlaceholderHeightRef.current}
        activeBranch={isActive ? activeBranch : null}
        previewEnabled={isReady && !isCollapsed && !projectsCollapsed && !runContextMenu && !projectContextMenu}
        menuOpen={projectContextMenu?.project.path === proj.path}
        onClick={() => onSelectProject(proj)}
        onPointerDown={(event) => {
          projectDrag.startPress(event, index, onReorderProjects ? { minIndex: 0, maxIndex: visibleProjects.length - 1 } : null);
        }}
        onContextMenu={openMenu}
      >
        <span className="proj-name-row">
          <strong>{proj.name}</strong>
          {live && branchName && (
            <span className={`proj-branch${live.behind ? " behind" : ""}`}>
              <span className="proj-branch-name">{branchName}</span>
              {detail && <span className="proj-branch-detail">{detail}</span>}
            </span>
          )}
        </span>
      </WorkspaceItem>
    );
  });

  const prevRunsState = previousRunsStateRef.current;
  const isWorkspaceSwitch = prevRunsState.activeRepo !== activeRepoKey;
  const fadeWorkspaceSwitch = isWorkspaceSwitch && prevRunsState.wasReady && visibleRuns.length > 0;
  const isRunViewSwitch = prevRunsState.showArchived !== showArchivedRuns;
  const renderRun = (id: string, index: number, dragBounds: { minIndex: number; maxIndex: number }) => {
    const cardKey = runCardKeys[id] ?? id;
    const isRestored = restoredRunKeys.has(cardKey);
    const isNewRun = isReady && !isWorkspaceSwitch && !isRunViewSwitch && !isRestored &&
      (!prevRunsState.wasReady || !prevRunsState.keys.has(cardKey));
    let entranceMode: CardEntranceMode = "none";
    if (!reduceMotion && isNewRun) {
      if (prevRunsState.wasReady && prevRunsState.keys.size > 0) entranceMode = "fade-delayed";
      else if (prevRunsState.wasReady && visibleRuns.length === 1) entranceMode = "fade";
      else entranceMode = "stagger";
    }
    const indicator = runIndicators[id];
    const light: RunLight = indicator?.working && !indicator.waitingForBash ? "working"
      : indicator?.unread ? "unread" : undefined;
    const pinColor = !showArchivedRuns ? pinnedRuns[id] : undefined;
    const canOpenMenu = !selection || (!showArchivedRuns && selection.has(id));
    const isChosen = (loadingRunId ?? currentRunId) === id;
    const isLoadingThisRun = loadingRunId === id && currentRunId !== id;
    const labelText = runLabels[id];
    return (
      <RunItem
        // A provisional card keeps its key when the durable Run ID arrives so
        // the same node is reused instead of remounting.
        key={cardKey}
        runId={id}
        index={index}
        reduceMotion={reduceMotion}
        entranceMode={entranceMode}
        pinColor={pinColor}
        light={light}
        className={`${!selection && isChosen ? "chosen" : ""} ${isLoadingThisRun ? "is-loading" : ""}`}
        checked={selection?.has(id)}
        canOpenMenu={canOpenMenu}
        disabled={!!selection && id.startsWith("pending-")}
        onClick={() => {
          if (selection) return toggleSelection(id);
          closeDrawer();
          onLoadRun(id);
        }}
        onPointerDown={(event) => {
          if (!canOpenMenu) return;
          const reorder = !selection && onReorderRuns && event.pointerType !== "touch";
          runDrag.startPress(event, index, reorder ? dragBounds : null);
        }}
        selected={isChosen}
        busy={isLoadingThisRun}
        menuOpen={runContextMenu?.runId === id}
        previewEnabled={!selection && !isCollapsed && !runsCollapsed && !runContextMenu && !projectContextMenu && !newSectionIds}
        provisionalPrompt={id.startsWith("pending-") ? labelText : undefined}
        onContextMenu={(e) => {
          const anchor = contextMenuAnchor(e);
          if (!anchor || !canOpenMenu) return;
          setProjectContextMenu(null);
          setRunContextMenu({
            ...anchor, runId: id,
            // The durable ID may replace a pending card while its menu is open.
            provisionalPrompt: id.startsWith("pending-") ? runLabels[id] : undefined,
          });
        }}
      >
        <RunStatus pinColor={pinColor} light={light}
          hookTarget={!!hookTargets?.has(id)} reduceMotion={reduceMotion} />
        <RunTitle id={id} text={labelText} mode={runModes[id]} working={light === "working"} />
        {selection && (
          <span className="run-selection-mark" aria-hidden="true">{selection.has(id) && <Check size={12} strokeWidth={3} />}</span>
        )}
      </RunItem>
    );
  };
  const runCards = runGroups.flatMap((group, groupIndex) => {
    const { key, label, isSection, collapsed, ids, start } = group;
    const bounds = { minIndex: start, maxIndex: start + ids.length - 1 };
    const cards: React.ReactElement[] = [];
    let cursor = 0;
    const skipTo = (end: number) => {
      if (runWindow && end > cursor) cards.push(<div key={`gap:${key}:${cursor}`} aria-hidden="true"
        style={{ flex: `0 0 ${(end - cursor) * runWindow.pitch}px` }} />);
      cursor = end;
    };
    const addCard = (i: number) => {
      skipTo(i);
      cards.push(renderRun(ids[i], start + i, bounds));
      cursor++;
    };
    if (runWindow) runWindow.indices(groupIndex, selecting).forEach(addCard);
    else ids.forEach((_, i) => addCard(i));
    skipTo(ids.length);
    if (!hasRunHeading(group, runGroups.length)) return cards;
    const toggleGroup = () => {
      runDrag.cancelDrag();
      setRunContextMenu(null);
      if (selection && !collapsed) {
        const next = new Set(selection);
        for (const id of ids) next.delete(id);
        setSelection(next);
      }
      onSetGroupCollapsed(key, !collapsed);
    };
    return [
      <RunGroupHeading key={`group:${activeRepoKey}:${key}`} label={isSection ? label : t(label)}
        collapsed={collapsed} onToggle={toggleGroup} onDelete={isSection ? onDeleteSection : undefined}
        onManageHooks={key === "Ambient" ? onManageHooks : undefined} empty={!collapsed && !ids.length} />,
      ...cards,
    ];
  });

  const projectsViewDirection = showArchivedProjects ? 1 : -1;
  const runsViewDirection = showArchivedRuns ? 1 : -1;
  const projectsViewKey = showArchivedProjects ? "archived" : "active";
  const runsViewKey = showArchivedRuns ? "archived" : "active";

  const projectsListContent = (
    <>
      {reduceMotion ? projectCards : <AnimatePresence onExitComplete={() => setProjectExitActive(false)}>{projectCards}</AnimatePresence>}
      {visibleProjects.length === 0 && (
        <div ref={projectsPlaceholderRef} className="projects-placeholder">
          <span>{showArchivedProjects ? t("暂无已归档项目") : t("暂无项目")}</span>
        </div>
      )}
    </>
  );

  const runsListContent = (
    <>
      {/* Scrolled-out rows must not linger in the flow for an exit animation. */}
      {reduceMotion || runWindow
        ? runCards
        : <AnimatePresence>{runCards}</AnimatePresence>}
      {runGroups.length === 0 && (
        <div className="run-placeholder">
          <span>{showArchivedRuns ? t("暂无已归档对话") : t("暂无对话记录")}</span>
        </div>
      )}
    </>
  );

  const isMenuProjectArchived = Boolean(projectContextMenu?.project.archived);
  const showBranchActions = projectContextMenu && workspaceKey(projectContextMenu.project.path) === activeRepoKey && activeBranch.status;
  const localChangesItem = projectContextMenu && (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      className="context-menu-item"
      onPointerEnter={() => prefetchLocalChanges(projectContextMenu.project.path)}
      onFocus={() => prefetchLocalChanges(projectContextMenu.project.path)}
      onClick={() => {
        prefetchLocalChanges(projectContextMenu.project.path);
        setProjectContextMenu(null);
        closeDrawer();
        onOpenLocalChanges(projectContextMenu.project);
      }}
    >
      <FileDiff size={14} />
      <span>{t("本地变更")}</span>
    </button>
  );
  const isMenuRunArchived = Boolean(runContextMenu && archivedRunIds?.has(runContextMenu.runId));
  const isMenuRunPending = Boolean(runContextMenu?.runId.startsWith("pending-"));
  const menuRunPinColor = runContextMenu && !isMenuRunArchived ? pinnedRuns[runContextMenu.runId] : undefined;
  const pinFromMenu = (color: PinDotColor) => {
    if (!runContextMenu || !onPinRun) return;
    setRunContextMenu(null);
    onPinRun(runContextMenu.runId, color);
    setLastPinColor(color);
    writeStorageString(STORAGE_KEYS.lastPinColor, color);
  };

  return (
    <SidebarFrame collapse={collapse} onToggle={toggleCollapsed}
      onKeyDown={e => {
        if (selection && e.key === "Escape" && e.currentTarget.contains(e.target as Node)) {
          e.preventDefault(); setSelection(null);
        }
      }}>
      <div className="sidebar-brand-row">
        <div className="brand" aria-label="Pi^n">
          <PiBrandMark {...SIDEBAR_MARK_SIZE} />
        </div>
      </div>

      <SidebarSectionHeader
        title={t("工作区")}
        className="projects-label"
        folded={projectsCollapsed}
        listId={projectsListId}
        toggleLabel={projectsCollapsed ? t("展开项目列表") : t("收起项目列表")}
        onToggle={toggleProjectsCollapsed}
        addAction={<AddWorkspaceButton busy={isOpeningProject} onOpen={onOpenProject} />}
      >
        <button
          type="button"
          className={`sidebar-archive-btn${showArchivedProjects ? " is-active" : ""}`}
          aria-label={showArchivedProjects ? t("返回项目列表") : t("查看已归档项目")}
          aria-pressed={showArchivedProjects}
          onClick={toggleArchivedProjects}
        >
          <ArchiveDrawer size={15} />
        </button>
      </SidebarSectionHeader>

      <div className={`sidebar-list-disclosure projects-list-disclosure${projectsCollapsed ? " is-folded" : ""}`}>
        <div
          {...sidebarScrollbarProps}
          ref={projectsListRef}
          id={projectsListId}
          className={`projects-list${projectExitActive ? " is-removing" : ""}`}
          inert={projectsCollapsed}
          onClickCapture={projectDrag.onListClickCapture}
        >
          {reduceMotion ? (
            <div className="projects-list-view">{projectsListContent}</div>
          ) : (
            <AnimatePresence mode="wait" initial={false} custom={projectsViewDirection}>
              <motion.div
                key={projectsViewKey}
                className="projects-list-view"
                custom={projectsViewDirection}
                variants={LIST_VIEW_VARIANTS}
                initial="enter"
                animate="center"
                exit="exit"
              >
                {projectsListContent}
              </motion.div>
            </AnimatePresence>
          )}
        </div>
      </div>

      {selection && !isCollapsed && !runsCollapsed ? <RunSelectionBar ids={selectedIds} total={selectableIds.length}
        moveAction={!showArchivedRuns && sectionAction(selectedIds, true)}
        onToggleAll={() => setSelection(new Set(selectedIds.length === selectableIds.length ? [] : selectableIds))}
        onDelete={onDeleteRuns} onCancel={() => setSelection(null)} /> : <SidebarSectionHeader
        title={t("对话")}
        className="runs-label"
        folded={runsCollapsed}
        listId={runsListId}
        toggleLabel={runsCollapsed ? t("展开对话列表") : t("收起对话列表")}
        onToggle={toggleRunsCollapsed}
        addAction={(
          <button
            type="button"
            className="sidebar-add-btn icon-tiny-btn"
            aria-label={t("新建对话")}
            aria-keyshortcuts="Meta+N Control+N"
            onClick={startConversation}
          >
            <Plus size={SIDEBAR_ICON_SIZE} />
          </button>
        )}
      >
        <button
          type="button"
          className={`sidebar-archive-btn${showArchivedRuns ? " is-active" : ""}`}
          aria-label={showArchivedRuns ? t("返回对话列表") : t("查看已归档对话")}
          aria-pressed={showArchivedRuns}
          onClick={toggleArchivedRuns}
        >
          <ArchiveDrawer size={15} />
        </button>
        <button type="button" className="icon-tiny-btn" aria-label={t("选择对话")}
          disabled={!selectableIds.length} onClick={beginSelection}>
          <ListChecks size={15} />
        </button>
        {onOpenSearch && (
          <button
            type="button"
            className="icon-tiny-btn"
            aria-label={t("搜索当前项目对话 (⌘G / Ctrl+G)")}
            onClick={onOpenSearch}
          >
            <Search size={14} />
          </button>
        )}
      </SidebarSectionHeader>}
      <div className="runs-list-slot">
        <div className={`sidebar-list-disclosure runs-list-disclosure${runsCollapsed ? " is-folded" : ""}`}>
          <div
            {...sidebarScrollbarProps}
            ref={runsListRef}
            id={runsListId}
            className="runs-list"
            inert={runsCollapsed}
            onClickCapture={runDrag.onListClickCapture}
          >
            {!isReady ? (
              <div className="sidebar-skeleton-wrap" aria-hidden="true">
                <div className="sidebar-skeleton-item">
                  <div className="sidebar-skeleton-dot" />
                  <div className="sidebar-skeleton-lines">
                    <div className="sidebar-skeleton-line title" style={{ width: "75%" }} />
                    <div className="sidebar-skeleton-line sub" style={{ width: "45%" }} />
                  </div>
                </div>
                <div className="sidebar-skeleton-item">
                  <div className="sidebar-skeleton-dot" />
                  <div className="sidebar-skeleton-lines">
                    <div className="sidebar-skeleton-line title" style={{ width: "60%" }} />
                    <div className="sidebar-skeleton-line sub" style={{ width: "35%" }} />
                  </div>
                </div>
                <div className="sidebar-skeleton-item">
                  <div className="sidebar-skeleton-dot" />
                  <div className="sidebar-skeleton-lines">
                    <div className="sidebar-skeleton-line title" style={{ width: "80%" }} />
                    <div className="sidebar-skeleton-line sub" style={{ width: "50%" }} />
                  </div>
                </div>
              </div>
            ) : reduceMotion ? (
              <div className="runs-list-view">{runsListContent}</div>
            ) : (
              <AnimatePresence key={activeRepoKey} mode="wait" initial={fadeWorkspaceSwitch} custom={runsViewDirection}>
                <motion.div
                  key={runsViewKey}
                  className="runs-list-view"
                  custom={runsViewDirection}
                  variants={RUN_LIST_VIEW_VARIANTS}
                  initial={fadeWorkspaceSwitch ? "workspaceEnter" : "enter"}
                  animate="center"
                  exit="exit"
                >
                  {runsListContent}
                </motion.div>
              </AnimatePresence>
            )}
            <div ref={observeRunsEnd} aria-hidden="true" />
          </div>
        </div>
      </div>

      <div className="sidebar-bottom">
        <button
          type="button"
          className="sidebar-bottom-btn"
          onClick={onOpenSettings}
          aria-label={t("设置")}
        >
          <Settings2 size={16} />
          <span>{t("设置")}</span>
          {hasUpdateAvailable && (
            <i className="sidebar-update-dot" aria-hidden="true" title={t("发现新版本")} />
          )}
        </button>
        <ProviderUsageRings collapsed={isCollapsed} runIndicators={runIndicators} />
        <ThemeButton />
      </div>

      {projectContextMenu && (
        <ContextMenu
          anchor={projectContextMenu}
          label={projectContextMenu.project.name}
          onClose={() => setProjectContextMenu(null)}
        >
          {showBranchActions && <>
            <WorkspaceBranchMenuSection
              branch={activeBranch}
              onSynced={(restoreFocus) => {
                if (restoreFocus && projectContextMenu.trigger.isConnected) projectContextMenu.trigger.focus({ preventScroll: true });
                setProjectContextMenu(null);
              }}
            />
            {localChangesItem}
            <div className="context-menu-divider workspace-branch-menu-divider" />
          </>}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="context-menu-item"
            onClick={() => {
              onCancelPendingPromptCopy();
              void copyTextToClipboard(normalizeWorkspacePath(projectContextMenu.project.path));
              setProjectContextMenu(null);
            }}
          >
            <Copy size={14} />
            <span>{t("复制仓库路径")}</span>
          </button>
          {!showBranchActions && localChangesItem}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="context-menu-item"
            onClick={() => {
              const project = projectContextMenu.project;
              setProjectContextMenu(null);
              if (isMenuProjectArchived) onUnarchiveProject(project);
              else {
                if (workspaceKey(project.path) === activeRepoKey) setArchivedRunsWorkspace(null);
                onArchiveProject(project);
              }
            }}
          >
            {isMenuProjectArchived ? <RotateCcw size={14} /> : <ArchiveDrawer size={14} />}
            <span>{isMenuProjectArchived ? t("取消归档项目") : t("归档项目")}</span>
          </button>
          <div className="context-menu-divider" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="context-menu-item danger"
            onClick={() => {
              const project = projectContextMenu.project;
              setProjectContextMenu(null);
              onRemoveProject(project);
            }}
          >
            <Trash2 size={14} />
            <span>{t("从项目列表移除")}</span>
          </button>
        </ContextMenu>
      )}

      <AnimatePresence>
        {newSectionIds && (
          <LazyNewSectionDialog key="new-section" names={sectionNames} onClose={() => setNewSectionIds(null)}
            onCreate={name => moveToSection(newSectionIds, name)} />
        )}
      </AnimatePresence>

      {runContextMenu && selection && (
        <ContextMenu anchor={runContextMenu} label={t("已选 {0} 项", selectedIds.length)} onClose={() => setRunContextMenu(null)}>
          {sectionAction(selectedIds)}
        </ContextMenu>
      )}

      {runContextMenu && !selection && (
        <ContextMenu
          anchor={runContextMenu}
          label={conversationTitle(runContextMenu.runId, runLabels[runContextMenu.runId], runModes[runContextMenu.runId])}
          onClose={() => setRunContextMenu(null)}
        >
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="context-menu-item"
            disabled={isMenuRunPending}
            onClick={() => {
              onCancelPendingPromptCopy();
              void copyTextToClipboard(runContextMenu.runId);
              setRunContextMenu(null);
            }}
          >
            <Hash size={14} />
            <span>{t("复制对话ID")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="context-menu-item"
            onClick={() => {
              const { runId, provisionalPrompt } = runContextMenu;
              setRunContextMenu(null);
              onCopyRunPrompt(runId, provisionalPrompt);
            }}
          >
            <Copy size={14} />
            <span>{t("复制提示词")}</span>
          </button>
          {onBranchRun && runModes[runContextMenu.runId] === "serial" &&
            (["serial", "graph"] as const).map(mode => mode === "graph" && !allowCompileBranch ? null : (
              <button
                key={mode}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="context-menu-item"
                disabled={isMenuRunPending}
                onClick={() => {
                  setRunContextMenu(null);
                  if (isMenuRunArchived) setArchivedRunsWorkspace(null);
                  onBranchRun(runContextMenu.runId, undefined, mode);
                }}
              >
                {mode === "graph" ? <Forward size={14} /> : <Split size={14} className="conversation-branch-icon" />}
                <span>{mode === "graph" ? t("转到 Compile") : t("创建分支")}</span>
              </button>
            ))}
          {!isMenuRunArchived && onPinRun && onUnpinRun && (
            menuRunPinColor ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="context-menu-item"
                  onClick={() => {
                    const runId = runContextMenu.runId;
                    setRunContextMenu(null);
                    onUnpinRun(runId);
                  }}
                >
                  <PinOff size={14} />
                  <span>{t("取消置顶")}</span>
                </button>
                <ContextMenuSubmenu
                  label={t("置顶颜色")}
                  triggerContent={
                    <>
                      <span
                        className={`context-menu-pin-swatch is-color-${menuRunPinColor}`}
                        aria-hidden="true"
                      />
                      <span>{t("置顶颜色")}</span>
                    </>
                  }
                >
                  {PIN_DOT_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      className="context-menu-item context-menu-color-item"
                      aria-checked={menuRunPinColor === color}
                      data-pin-color={color}
                      onClick={() => pinFromMenu(color)}
                    >
                      <span className={`context-menu-pin-swatch is-color-${color}`} aria-hidden="true" />
                      <span><PinColorLabel color={color} /></span>
                      {menuRunPinColor === color && (
                        <Check size={13} className="context-menu-check" aria-hidden="true" />
                      )}
                    </button>
                  ))}
                </ContextMenuSubmenu>
              </>
            ) : (
              <ContextMenuSubmenu
                label={t("置顶颜色")}
                disabled={isMenuRunPending}
                triggerContent={
                  <>
                    <Pin size={14} />
                    <span>{t("置顶对话")}</span>
                  </>
                }
                onTriggerClick={() => pinFromMenu(lastPinColor)}
              >
                {PIN_DOT_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className="context-menu-item context-menu-color-item"
                    data-pin-color={color}
                    onClick={() => pinFromMenu(color)}
                  >
                    <span className={`context-menu-pin-swatch is-color-${color}`} aria-hidden="true" />
                    <span><PinColorLabel color={color} /></span>
                  </button>
                ))}
              </ContextMenuSubmenu>
            )
          )}
          {!isMenuRunArchived && sectionAction([runContextMenu.runId])}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="context-menu-item"
            disabled={isMenuRunPending}
            onClick={() => {
              const runId = runContextMenu.runId;
              setRunContextMenu(null);
              if (isMenuRunArchived) onUnarchiveRun(runId);
              else onArchiveRun(runId);
            }}
          >
            {isMenuRunArchived ? <RotateCcw size={14} /> : <ArchiveDrawer size={14} />}
            <span>{isMenuRunArchived ? t("取消归档对话") : t("归档对话")}</span>
          </button>
          <div className="context-menu-divider" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="context-menu-item danger"
            disabled={isMenuRunPending}
            onClick={() => {
              const runId = runContextMenu.runId;
              setRunContextMenu(null);
              onDeleteRun(runId);
            }}
          >
            <Trash2 size={14} />
            <span>{t("删除此条历史")}</span>
          </button>
        </ContextMenu>
      )}
    </SidebarFrame>
  );
});

Sidebar.displayName = "Sidebar";
