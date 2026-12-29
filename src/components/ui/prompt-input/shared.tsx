import type { OpenEditor } from "../../../features/conversation/application/editSession";
import type { CaptureSubmissionView, SubmitMessage } from "../../../features/conversation/application/submission";
import React from "react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion, type HTMLMotionProps } from "motion/react";
import type { ComposerDestination } from "../../../features/conversation/domain/composerTarget";
import type { ComposerDrafts } from "../../../services/composerDrafts";
import type { PlanMode } from "../../../types";

export const MAX_EXTERNAL_ATTACHMENT_BYTES = 22 * 1024 * 1024;
export const MAX_VISION_IMAGE_INPUT_BYTES = 100 * 1024 * 1024;
export const MAX_TOTAL_INLINE_IMAGE_BASE64_BYTES = 24 * 1024 * 1024;
export const MAX_COMPOSER_ATTACHMENTS = 10;

const VISION_IMAGE_TYPES: Record<string, string> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
};

const VISION_IMAGE_EXTS: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const MIME_TO_DEFAULT_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "text/plain": "txt",
  "application/pdf": "pdf",
};

export function normalizeIncomingFile(file: File): File {
  if (file.name && file.name.trim()) return file;
  const normalizedType = file.type.trim().toLowerCase();
  const ext = MIME_TO_DEFAULT_EXT[normalizedType] ?? (normalizedType.startsWith("image/") ? "png" : "bin");
  const prefix = normalizedType.startsWith("image/") ? "pasted-image" : "pasted-file";
  try {
    return new File([file], `${prefix}.${ext}`, {
      type: file.type,
      lastModified: file.lastModified || Date.now(),
    });
  } catch {
    return file;
  }
}

/** Return a vision-API-compatible MIME type for raster images that can travel
 * inline via Pi RPC `images`; vector/unsupported formats (e.g. SVG) fall
 * through to external read-only file attachments so the agent can read them. */
export function visionImageMimeType(file: Pick<File, "name" | "type">): string | null {
  const normalized = file.type.trim().toLowerCase();
  if (normalized) return VISION_IMAGE_TYPES[normalized] ?? null;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return VISION_IMAGE_EXTS[ext] ?? null;
}

export const OpenEditorContext = React.createContext<OpenEditor | null>(null);
export const SubmissionViewContext = React.createContext<CaptureSubmissionView | null>(null);

// Delivery errors belong to the foreground, not to the draft or command popover.
export const WorkspaceBannerContext = React.createContext<HTMLElement | null>(null);
export const SubmissionErrorContext = React.createContext<(message: string) => void>(console.error);

export interface SuggestionCandidate {
  completion?: { token: string; index: number };
  id: string;
  type: "file" | "skill" | "command";
  isModel?: boolean;
  title: string;
  subtitle?: string;
  value: string;
  badge?: string;
  _score?: number;
}

export interface PromptBoxProps
  extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "onSubmit"> {
  value?: string;
  onChange?: (e: React.ChangeEvent<HTMLTextAreaElement> | any) => void;
  onSubmit?: SubmitMessage;
  placeholder?: string;
  disabled?: boolean;
  /** Keep the local draft editable when this Run can no longer accept input. */
  draftOnly?: boolean;
  isBusy?: boolean;
  compact?: boolean;
  isWorking?: boolean;
  onInterrupt?: () => void;
  onWithdraw?: () => Promise<void>;
  onSendQueued?: () => Promise<void>;
  destination?: ComposerDestination | null;
  draftStore?: ComposerDrafts;
  draftKey?: string;
  onContinue?: () => boolean | void | Promise<boolean | void>;
  planMode?: PlanMode;
  onPlanModeChange?: (mode: PlanMode) => void;
  onCancel?: () => void;
  layoutId?: string;
  expandDelay?: number;
  onExpandedChange?: (expanded: boolean) => void;
  className?: string;
  repository?: string;
  runId?: string;
  node?: string;
  nodeSessionId?: string;
  conversationModel?: boolean;
  isMerger?: boolean;
}

export const PROMPT_BOX_RESIZE_DURATION = 0.3;
export const COMPOSER_EASE = [0.22, 1, 0.36, 1] as const;

export interface SendButtonHandoffSnapshot {
  backgroundColor: string;
  color: string;
  opacity: string;
  boxShadow: string;
}

export interface ComposerHandoffSnapshot {
  borderRadius: string;
  left: number;
  bottom: number;
  width: number;
  height: number;
  backgroundColor: string;
  selectorMode: PlanMode | undefined;
  selectorOpacity: number;
  modelGap: number | null;
  sendButton: SendButtonHandoffSnapshot | null;
  capturedAt: number;
}

export interface ActiveComposerRegistration {
  element: HTMLDivElement;
  selectorMode: PlanMode | undefined;
}

export const activeComposers = new Map<string, ActiveComposerRegistration>();
export const departingComposerSnapshots = new Map<string, ComposerHandoffSnapshot>();
export const HANDOFF_SNAPSHOT_TTL_MS = 120;

export function measureSendButtonSnapshot(
  button: HTMLButtonElement | null
): SendButtonHandoffSnapshot | null {
  if (!button) return null;
  const style = getComputedStyle(button);
  return {
    backgroundColor: style.backgroundColor,
    color: style.color,
    opacity: style.opacity,
    boxShadow: style.boxShadow,
  };
}

export function measureComposerSnapshot(
  element: HTMLDivElement,
  selectorMode: PlanMode | undefined
): ComposerHandoffSnapshot | null {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const style = getComputedStyle(element);
  const send = element.querySelector<HTMLButtonElement>(".prompt-box-send-btn");
  const controls = element.querySelector(".prompt-box-model-picker");
  const slot = element.querySelector(".prompt-box-mode-slot");
  const selector = slot?.querySelector(".prompt-box-mode-selector");
  return {
    left: rect.left,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
    backgroundColor: style.backgroundColor,
    borderRadius: style.borderRadius,
    selectorMode,
    // A quick reversal can catch the selector entering or its slot fading out.
    selectorOpacity: slot && selector ? Number(getComputedStyle(slot).opacity) * Number(getComputedStyle(selector).opacity) : 0,
    modelGap: send && controls ? send.getBoundingClientRect().left - controls.getBoundingClientRect().right : null,
    sendButton: measureSendButtonSnapshot(send),
    capturedAt: performance.now(),
  };
}

// A second click under a stationary pointer must not interrupt the turn
// we just sent. Moving away releases this guard early.
export const SEND_GRACE_MS = 500;
export const SEND_GRACE_FALLBACK_MS = 1500;

// Settings takes 240ms to close. Move the controls together once the composer
// is visible, without replaying these effects on navigation or initial mount.
const settingsTransition = { delay: 0.24, duration: 0.28, ease: [0.32, 0, 0.2, 1] } as const;

function AnimatedAction(props: HTMLMotionProps<"button">) {
  const present = useIsPresent();
  return (
    <motion.button {...props} inert={!present}
      initial={{ "--action-presence": 0 }} animate={{ "--action-presence": 1 }}
      exit={{ "--action-presence": 0 }} transition={props.transition ?? settingsTransition} />
  );
}

export function ComposerActionButton({ visible, ...props }: HTMLMotionProps<"button"> & { visible: boolean }) {
  const reduceMotion = useReducedMotion();
  if (reduceMotion) return visible ? <motion.button {...props} /> : null;
  return <AnimatePresence initial={false}>{visible && <AnimatedAction {...props} />}</AnimatePresence>;
}

// Collapse the slot, not its contents, to keep both labels and the sliding
// indicator at their natural width throughout the transition.
export function ModeSelectorSlot({ children, reduceMotion, handoffOpacity, onHandoffEnd }: {
  children: React.ReactNode;
  reduceMotion: boolean | null;
  handoffOpacity?: number;
  onHandoffEnd?: () => void;
}) {
  const present = useIsPresent();
  if (onHandoffEnd) {
    return (
      <motion.div className="prompt-box-mode-slot" inert
        style={{ width: 0, justifyContent: "flex-end", overflow: "visible" }}
        initial={{ opacity: handoffOpacity }} animate={{ opacity: 0 }}
        transition={{ duration: 0.05, ease: "easeOut" }}
        onAnimationComplete={onHandoffEnd}>
        {children}
      </motion.div>
    );
  }
  const collapsed = { width: 0, opacity: 0, scale: 0.92 };
  return (
    <motion.div className="prompt-box-mode-slot" inert={!present}
      initial={reduceMotion ? false : collapsed}
      animate={{ width: "auto", opacity: 1, scale: 1 }}
      exit={collapsed}
      transition={reduceMotion ? { duration: 0 } : settingsTransition}>
      {children}
    </motion.div>
  );
}

export const MODE_OPTIONS: Array<{ id: PlanMode; label: string }> = [
  { id: "serial", label: "Direct" },
  { id: "graph", label: "Compile" },
];

export function PromptModeOption({ item, selected, onSelect, pillLayoutId, reduceMotion }: {
  item: (typeof MODE_OPTIONS)[number];
  selected: boolean;
  onSelect: PromptBoxProps["onPlanModeChange"];
  pillLayoutId: string;
  reduceMotion: boolean | null;
}) {
  return (
    <div className="prompt-box-mode-option">
      <button
        type="button"
        className={`prompt-box-mode-btn ${selected ? "active" : ""}`}
        aria-pressed={selected}
        data-label={item.label}
        onClick={(event) => {
          event.stopPropagation();
          onSelect?.(item.id);
        }}
      >
        {selected && (
          <motion.div
            layoutId={`mode-pill-indicator-${pillLayoutId}`}
            layoutCrossfade={false}
            layoutDependency={item.id}
            initial={false}
            aria-hidden="true"
            className="prompt-box-mode-pill-indicator"
            transition={{ layout: reduceMotion ? { duration: 0 } : {
              type: "spring",
              stiffness: 520,
              damping: 36,
            } }}
          />
        )}
        <span className="prompt-box-mode-text">{item.label}</span>
      </button>
    </div>
  );
}
