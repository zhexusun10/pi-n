import { useSyncExternalStore } from "react";
import { tokens } from "../tokens";
import type { StreamingBehavior } from "./apiContract.generated";

/** Browser-local UI preferences: never part of the Run snapshot or backend config. */
export const AUTO_EXPAND_COT_KEY = "pi_n_auto_expand_cot_v1";
const CODEX_USAGE_KEY = "pi_n_codex_usage_v1";
const CLAUDE_USAGE_KEY = "pi_n_claude_usage_v1";
const COMPOSER_BUTTONS_KEY = "pi_n_composer_buttons_v1";
const STREAMING_BEHAVIOR_KEY = "pi_n_streaming_behavior_v1";
const HOME_TEXT_HIDDEN_KEY = "pi_n_home_text_hidden_v1";
export const LANDING_BACKGROUND_KEY = "pi_n_landing_background_v1";
export const CUSTOM_LANDING_BACKGROUND_KEY = "pi_n_custom_landing_background_v1";
export const ACCENT_COLOR_KEY = "pi_n_accent_color_v1";
export const CUSTOM_ACCENT_HEX_KEY = "pi_n_custom_accent_hex_v1";
export const CUSTOM_ACCENT_SECONDARY_HEX_KEY = "pi_n_custom_accent_secondary_hex_v1";
export const DEFAULT_CUSTOM_ACCENT_HEX = "#F09082"; // Thinking card coral (--pi-coral).
export const COLLAPSE_CARDS_KEY = "pi_n_collapse_cards_v1";
export const COMPLETION_NOTIFICATIONS_KEY = "pi_n_completion_notifications_v1";
export const COMPLETION_NOTIFICATION_SOUND_KEY = "pi_n_completion_notification_sound_v1";
export type LandingBackground = "grid" | "pixels" | "custom";
export type CustomCodeLanguage = "html" | "css" | "svg" | "js" | "glsl";
export function backgroundWebUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export type CustomLandingBackground =
  | { kind: "web"; name: string; url: string }
  | { kind: "image" | "video"; name: string; mediaId: string }
  | {
      kind: "image";
      name: string;
      dataUrl: string;
    }
  | {
      kind: "code";
      name: string;
      language: CustomCodeLanguage;
      code: string;
    };
export type AccentColor = "black" | "blue" | "custom";

type ReadableStorage = Pick<Storage, "getItem">;
type WritableStorage = Pick<Storage, "setItem" | "removeItem">;

function readableStorage(storage?: ReadableStorage): ReadableStorage | null {
  if (storage) return storage;
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch { }
  return null;
}

function writableStorage(storage?: WritableStorage): WritableStorage | null {
  if (storage) return storage;
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch { }
  return null;
}

// Keep the first-paint fallback in public/theme-init.js in sync.
export type ThemePreference = "light" | "dark" | "system";
const THEME_KEY = "pi_n_theme_v1";
const systemTheme = typeof window !== "undefined" ? window.matchMedia?.("(prefers-color-scheme: dark)") : undefined;
const reducedMotion = typeof window !== "undefined" ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : undefined;
function subscribeToMotion(listener: () => void) {
  reducedMotion?.addEventListener("change", listener);
  return () => reducedMotion?.removeEventListener("change", listener);
}

const motionReduced = () => !!reducedMotion?.matches;

export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeToMotion, motionReduced, motionReduced);
}

const themeListeners = new Set<() => void>();
let themePreference: ThemePreference = (() => {
  try {
    const saved = readableStorage()?.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch { /* Follow the system. */ }
  return "system";
})();

export function currentThemePreference(): ThemePreference {
  return themePreference;
}

export function isDarkMode(): boolean {
  return themePreference === "system" ? !!systemTheme?.matches : themePreference === "dark";
}

export function themeCanvasColor(dark: boolean): string {
  return dark ? "#1c1c1e" : "#FFFFFF";
}

function applyTheme() {
  if (typeof document === "undefined") return;
  // A second toggle may have arrived while the browser captured the old view.
  const dark = isDarkMode();
  const root = document.documentElement;
  const changed = root.classList.contains("dark") !== dark;
  root.classList.toggle("dark", dark);
  // Capture the final palette, not the first frame of a button's hover fade.
  // Leave layout, scrolling and other ongoing animations alone.
  if (changed && typeof CSSTransition !== "undefined" && (themeTransition || reducedMotion?.matches)) {
    for (const animation of document.getAnimations()) {
      if (animation instanceof CSSTransition && /(?:color|shadow|fill|stroke)$/.test(animation.transitionProperty)) {
        animation.finish();
      }
    }
  }
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = themeCanvasColor(dark);
  for (const listener of themeListeners) listener();
}

let themeTransition: ViewTransition | undefined;
function transitionTheme() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  themeTransition?.skipTransition();
  if (!document.startViewTransition || document.hidden || reducedMotion?.matches || root.classList.contains("dark") === isDarkMode()) {
    applyTheme();
    return;
  }
  root.classList.add("theme-transition");
  const transition = document.startViewTransition(applyTheme);
  themeTransition = transition;
  // Interrupted transitions still run their update, but reject `ready`.
  void transition.ready.catch(() => {});
  void transition.finished.then(() => {
    if (themeTransition !== transition) return;
    themeTransition = undefined;
    root.classList.remove("theme-transition");
  });
}

applyTheme();
systemTheme?.addEventListener("change", () => {
  if (themePreference === "system") transitionTheme();
});

export function setThemePreference(preference: ThemePreference): void {
  if (themePreference === preference) return;
  themePreference = preference;
  transitionTheme();
  try {
    writableStorage()?.setItem(THEME_KEY, preference);
  } catch { /* Keep the current theme even if storage is unavailable. */ }
}

export function toggleDarkMode(): void {
  setThemePreference(isDarkMode() ? "light" : "dark");
}

function subscribeToTheme(listener: () => void) {
  themeListeners.add(listener);
  return () => { themeListeners.delete(listener); };
}

export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribeToTheme, currentThemePreference, currentThemePreference);
}

export function useDarkMode(): boolean {
  return useSyncExternalStore(subscribeToTheme, isDarkMode, isDarkMode);
}

/** Watching an execution auto-expands reasoning blocks by default. Opt-out via stored preference. */
export function readAutoExpandCot(storage?: ReadableStorage): boolean {
  try {
    const store = readableStorage(storage);
    if (!store) return true;
    const value = store.getItem(AUTO_EXPAND_COT_KEY);
    if (value === null) return true;
    return value !== "0" && value !== "false";
  } catch {
    return true;
  }
}

let autoExpandCot = readAutoExpandCot();
const listeners = new Set<() => void>();

export function autoExpandCotEnabled(): boolean {
  return autoExpandCot;
}

export function setAutoExpandCot(enabled: boolean, storage?: WritableStorage): void {
  autoExpandCot = enabled;
  try {
    const store = writableStorage(storage);
    if (enabled) store?.setItem(AUTO_EXPAND_COT_KEY, "1");
    else store?.setItem(AUTO_EXPAND_COT_KEY, "0");
  } catch {
    // Storage may be blocked; the in-memory preference still applies this session.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Re-renders the mounted cards when the Settings toggle changes. */
export function useAutoExpandCot(): boolean {
  return useSyncExternalStore(subscribe, autoExpandCotEnabled, autoExpandCotEnabled);
}

type UsageVisibility = Readonly<{ codex: boolean; claude: boolean }>;
function readUsageVisible(key: string): boolean {
  try {
    const value = readableStorage()?.getItem(key);
    return value !== "0" && value !== "false";
  } catch {
    return true;
  }
}

let usageVisibility: UsageVisibility = {
  codex: readUsageVisible(CODEX_USAGE_KEY),
  claude: readUsageVisible(CLAUDE_USAGE_KEY),
};

const usageListeners = new Set<() => void>();
export function currentUsageVisibility(): UsageVisibility {
  return usageVisibility;
}

export function setUsageVisibility(visible: UsageVisibility): void {
  const previous = usageVisibility;
  if (previous.codex === visible.codex && previous.claude === visible.claude) return;
  usageVisibility = visible;
  try {
    const store = writableStorage();
    if (previous.codex !== visible.codex) store?.setItem(CODEX_USAGE_KEY, visible.codex ? "1" : "0");
    if (previous.claude !== visible.claude) store?.setItem(CLAUDE_USAGE_KEY, visible.claude ? "1" : "0");
  } catch { }
  for (const listener of usageListeners) listener();
}

function subscribeToUsage(listener: () => void) {
  usageListeners.add(listener);
  return () => { usageListeners.delete(listener); };
}

export function useUsageVisibility(): UsageVisibility {
  return useSyncExternalStore(subscribeToUsage, currentUsageVisibility, currentUsageVisibility);
}

type ComposerButtons = Readonly<{ attachment: boolean; terminal: boolean; ambientHook: boolean }>;

function readComposerButtons(): ComposerButtons {
  try {
    const saved = JSON.parse(readableStorage()?.getItem(COMPOSER_BUTTONS_KEY) ?? "{}");
    return {
      attachment: saved?.attachment !== false,
      terminal: saved?.terminal !== false,
      ambientHook: saved?.ambientHook !== false,
    };
  } catch {
    return { attachment: true, terminal: true, ambientHook: true };
  }
}

let composerButtons = readComposerButtons();
const composerListeners = new Set<() => void>();

export function currentComposerButtons(): ComposerButtons {
  return composerButtons;
}

export function setComposerButtons(buttons: ComposerButtons): void {
  composerButtons = buttons;
  try {
    writableStorage()?.setItem(COMPOSER_BUTTONS_KEY, JSON.stringify(buttons));
  } catch { }
  for (const listener of composerListeners) listener();
}

function subscribeToComposer(listener: () => void) {
  composerListeners.add(listener);
  return () => { composerListeners.delete(listener); };
}

export function useComposerButtons(): ComposerButtons {
  return useSyncExternalStore(subscribeToComposer, currentComposerButtons, currentComposerButtons);
}

let streamingBehavior: StreamingBehavior = "steer";
try {
  if (readableStorage()?.getItem(STREAMING_BEHAVIOR_KEY) === "followUp") streamingBehavior = "followUp";
} catch { }

export function currentStreamingBehavior(): StreamingBehavior {
  return streamingBehavior;
}

export function setStreamingBehavior(behavior: StreamingBehavior): void {
  streamingBehavior = behavior;
  try {
    writableStorage()?.setItem(STREAMING_BEHAVIOR_KEY, behavior);
  } catch { }
  for (const listener of composerListeners) listener();
}

export function useStreamingBehavior(): StreamingBehavior {
  return useSyncExternalStore(subscribeToComposer, currentStreamingBehavior, currentStreamingBehavior);
}

/** The backend owns this preference so it can skip prewarming before the UI starts.
 * Cache it locally to avoid flashing the mode selector while bootstrap is pending. */
const HIDE_COMPILE_MODE_KEY = "pi_n_hide_compile_mode_v1";
let hideCompileMode = false;
try {
  hideCompileMode = readableStorage()?.getItem(HIDE_COMPILE_MODE_KEY) === "1";
} catch { }

export function compileModeHidden(): boolean {
  return hideCompileMode;
}

export function setCompileModeHidden(hidden: boolean): void {
  hideCompileMode = hidden;
  try {
    writableStorage()?.setItem(HIDE_COMPILE_MODE_KEY, hidden ? "1" : "0");
  } catch { }
  for (const listener of compileListeners) listener();
}

export function useCompileModeHidden(): boolean {
  return useSyncExternalStore(subscribeToCompilePreferences, compileModeHidden, compileModeHidden);
}

const compileListeners = new Set<() => void>();

function subscribeToCompilePreferences(listener: () => void): () => void {
  compileListeners.add(listener);
  return () => { compileListeners.delete(listener); };
}

const CUSTOM_CODE_LANGUAGES = new Set<string>(["html", "css", "svg", "js", "glsl"]);

function isValidCustomLandingBackground(value: unknown): value is CustomLandingBackground {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || "blob" in record) return false;
  if (record.kind === "web") {
    return typeof record.url === "string" && backgroundWebUrl(record.url) === record.url;
  }
  if ((record.kind === "image" || record.kind === "video") && "mediaId" in record) {
    return !("dataUrl" in record) && typeof record.mediaId === "string" && /^[0-9a-f]{32}$/.test(record.mediaId);
  }
  if (record.kind === "image") {
    return typeof record.dataUrl === "string" && record.dataUrl.startsWith("data:image/");
  }
  if (record.kind === "code") {
    return typeof record.language === "string"
      && CUSTOM_CODE_LANGUAGES.has(record.language)
      && typeof record.code === "string"
      && record.code.trim().length > 0;
  }
  return false;
}

export function readCustomLandingBackground(storage?: ReadableStorage): CustomLandingBackground | null {
  try {
    const raw = readableStorage(storage)?.getItem(CUSTOM_LANDING_BACKGROUND_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidCustomLandingBackground(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The tri-colour grid is the default for new or invalid preferences. */
export function readLandingBackground(storage?: ReadableStorage): LandingBackground {
  try {
    const store = readableStorage(storage);
    const value = store?.getItem(LANDING_BACKGROUND_KEY);
    if (value === "pixels") return value;
    if (value === "custom") {
      return readCustomLandingBackground(store ?? undefined) ? "custom" : "grid";
    }
    return "grid";
  } catch {
    return "grid";
  }
}

let customLandingBackground: CustomLandingBackground | null = readCustomLandingBackground();
let landingBackground = readLandingBackground();
const backgroundListeners = new Set<() => void>();

export function currentLandingBackground(): LandingBackground {
  return landingBackground;
}

export function currentCustomLandingBackground(): CustomLandingBackground | null {
  return customLandingBackground;
}

export function setCustomLandingBackground(
  custom: CustomLandingBackground | null,
  storage?: WritableStorage,
): boolean {
  customLandingBackground = custom;
  let persisted = false;
  try {
    const store = writableStorage(storage);
    if (custom) store?.setItem(CUSTOM_LANDING_BACKGROUND_KEY, JSON.stringify(custom));
    else store?.removeItem(CUSTOM_LANDING_BACKGROUND_KEY);
    persisted = !!store;
  } catch {
    // Keep the choice for this session even if browser storage is blocked or full.
  }
  if (!custom && landingBackground === "custom") {
    landingBackground = "grid";
    try {
      writableStorage(storage)?.setItem(LANDING_BACKGROUND_KEY, "grid");
    } catch { }
  }
  for (const listener of backgroundListeners) listener();
  return persisted;
}

export function setLandingBackground(background: LandingBackground, storage?: WritableStorage): void {
  const effective: LandingBackground = background === "custom" && !customLandingBackground ? "grid" : background;
  landingBackground = effective;
  try {
    writableStorage(storage)?.setItem(LANDING_BACKGROUND_KEY, effective);
  } catch {
    // Keep the choice for this session even if browser storage is blocked.
  }
  for (const listener of backgroundListeners) listener();
}

function subscribeToBackground(listener: () => void): () => void {
  backgroundListeners.add(listener);
  return () => { backgroundListeners.delete(listener); };
}

export function useLandingBackground(): LandingBackground {
  return useSyncExternalStore(subscribeToBackground, currentLandingBackground, currentLandingBackground);
}

export function readHomeTextHidden(storage?: ReadableStorage): boolean {
  try {
    return readableStorage(storage)?.getItem(HOME_TEXT_HIDDEN_KEY) === "1";
  } catch {
    return false;
  }
}

let hideHomeText = readHomeTextHidden();

export function homeTextHidden(): boolean {
  return hideHomeText;
}

export function setHomeTextHidden(hidden: boolean, storage?: WritableStorage): void {
  hideHomeText = hidden;
  try {
    writableStorage(storage)?.setItem(HOME_TEXT_HIDDEN_KEY, hidden ? "1" : "0");
  } catch {
    // Storage may be blocked; keep the choice for this session.
  }
  for (const listener of backgroundListeners) listener();
}

export function useHomeTextHidden(): boolean {
  return useSyncExternalStore(subscribeToBackground, homeTextHidden, homeTextHidden);
}

export function useCustomLandingBackground(): CustomLandingBackground | null {
  return useSyncExternalStore(subscribeToBackground, currentCustomLandingBackground, currentCustomLandingBackground);
}

/** Normalize a 3- or 6-digit hex color string (with or without leading `#`) to `#RRGGBB`. */
export function normalizeHexColor(input: string): string | null {
  const cleaned = input.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    const expanded = cleaned.split("").map((ch) => ch + ch).join("");
    return `#${expanded.toUpperCase()}`;
  }
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return `#${cleaned.toUpperCase()}`;
  }
  return null;
}

function accentChannels(hex: string): number[] {
  const normalized = normalizeHexColor(hex) ?? DEFAULT_CUSTOM_ACCENT_HEX;
  return [1, 3, 5].map(offset => Number.parseInt(normalized.slice(offset, offset + 2), 16));
}

function relativeLuminance(rgb: number[]): number {
  const [r, g, b] = rgb.map(channel => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function hexToRgbTriplet(hex: string): string {
  return accentChannels(hex).join(" ");
}

/** Find the smallest white tint that meets the luminance floor. Using the
 * lighter inline-code surface (#36363B) as a reference leaves over 4.5:1 contrast. */
export function darkAccentRgbTriplet(hex: string): string {
  const rgb = accentChannels(hex);
  const minimum = 0.36;
  if (relativeLuminance(rgb) >= minimum) return rgb.join(" ");
  const tint = (amount: number) => rgb.map(c => Math.round(c + (255 - c) * amount / 255));
  let low = 0, high = 255;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (relativeLuminance(tint(mid)) < minimum) low = mid;
    else high = mid;
  }
  return tint(high).join(" ");
}

export function accentInverseTextColor(hex: string): string {
  return relativeLuminance(accentChannels(hex)) > 0.55 ? tokens.textPrimary : "#FFFFFF";
}

/** Derive the message bubble tint by mixing 8% of the primary accent onto white. */
export function deriveSecondaryAccentHex(primaryHex: string): string {
  const normalized = normalizeHexColor(primaryHex) ?? DEFAULT_CUSTOM_ACCENT_HEX;
  const r = Math.round(Number.parseInt(normalized.slice(1, 3), 16) * 0.08 + 255 * 0.92);
  const g = Math.round(Number.parseInt(normalized.slice(3, 5), 16) * 0.08 + 255 * 0.92);
  const b = Math.round(Number.parseInt(normalized.slice(5, 7), 16) * 0.08 + 255 * 0.92);
  const toHex = (value: number) => value.toString(16).padStart(2, "0").toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function readCustomAccentHex(storage?: ReadableStorage): string {
  try {
    const value = readableStorage(storage)?.getItem(CUSTOM_ACCENT_HEX_KEY);
    return (value && normalizeHexColor(value)) || DEFAULT_CUSTOM_ACCENT_HEX;
  } catch {
    return DEFAULT_CUSTOM_ACCENT_HEX;
  }
}

export function readCustomAccentSecondaryHex(storage?: ReadableStorage): string | null {
  try {
    const value = readableStorage(storage)?.getItem(CUSTOM_ACCENT_SECONDARY_HEX_KEY);
    return value ? normalizeHexColor(value) : null;
  } catch {
    return null;
  }
}

/** Blue is the default; preserve a saved black or custom hex accent. */
export function readAccentColor(storage?: ReadableStorage): AccentColor {
  try {
    const value = readableStorage(storage)?.getItem(ACCENT_COLOR_KEY);
    if (value === "black" || value === "custom") return value;
    if (value && normalizeHexColor(value)) return "custom";
    return "blue";
  } catch {
    return "blue";
  }
}

export function applyAccentColor(
  accent: AccentColor,
  customHex?: string,
  customSecondaryHex?: string | null,
): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.accentColor = accent;
  if (accent === "custom") {
    const resolved = normalizeHexColor(customHex ?? customAccentHex) ?? DEFAULT_CUSTOM_ACCENT_HEX;
    const secondaryInput = customSecondaryHex === undefined ? customAccentSecondaryHex : customSecondaryHex;
    const resolvedSecondary = (secondaryInput && normalizeHexColor(secondaryInput)) || deriveSecondaryAccentHex(resolved);
    root.style.setProperty("--custom-accent-color", resolved);
    root.style.setProperty("--custom-accent-rgb", hexToRgbTriplet(resolved));
    root.style.setProperty("--custom-accent-dark-rgb", darkAccentRgbTriplet(resolved));
    root.style.setProperty("--custom-accent-inverse", accentInverseTextColor(resolved));
    root.style.setProperty("--custom-accent-secondary-color", resolvedSecondary);
  } else {
    root.style.removeProperty("--custom-accent-color");
    root.style.removeProperty("--custom-accent-rgb");
    root.style.removeProperty("--custom-accent-dark-rgb");
    root.style.removeProperty("--custom-accent-inverse");
    root.style.removeProperty("--custom-accent-secondary-color");
  }
}

let customAccentHex = (() => {
  try {
    const store = readableStorage();
    const explicit = store?.getItem(CUSTOM_ACCENT_HEX_KEY);
    if (explicit) {
      const normalized = normalizeHexColor(explicit);
      if (normalized) return normalized;
    }
    const rawAccent = store?.getItem(ACCENT_COLOR_KEY);
    if (rawAccent) {
      const normalized = normalizeHexColor(rawAccent);
      if (normalized) return normalized;
    }
  } catch { }
  return DEFAULT_CUSTOM_ACCENT_HEX;
})();
let customAccentSecondaryHex: string | null = readCustomAccentSecondaryHex();
let accentColor = readAccentColor();
applyAccentColor(accentColor, customAccentHex, customAccentSecondaryHex);
const accentColorListeners = new Set<() => void>();

export function currentAccentColor(): AccentColor {
  return accentColor;
}

export function currentCustomAccentHex(): string {
  return customAccentHex;
}

export function currentCustomAccentSecondaryHex(): string | null {
  return customAccentSecondaryHex;
}

export function setCustomAccentHex(hex: string, storage?: WritableStorage): void {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return;
  customAccentHex = normalized;
  if (accentColor === "custom") {
    applyAccentColor("custom", normalized, customAccentSecondaryHex);
  }
  try {
    writableStorage(storage)?.setItem(CUSTOM_ACCENT_HEX_KEY, normalized);
  } catch {
    // Keep the choice for this session even if browser storage is blocked.
  }
  for (const listener of accentColorListeners) listener();
}

export function setCustomAccentSecondaryHex(hex: string | null, storage?: WritableStorage): void {
  const normalized = hex === null ? null : normalizeHexColor(hex);
  if (hex !== null && !normalized) return;
  customAccentSecondaryHex = normalized;
  if (accentColor === "custom") {
    applyAccentColor("custom", customAccentHex, normalized);
  }
  try {
    const store = writableStorage(storage);
    if (normalized) store?.setItem(CUSTOM_ACCENT_SECONDARY_HEX_KEY, normalized);
    else store?.removeItem(CUSTOM_ACCENT_SECONDARY_HEX_KEY);
  } catch {
    // Keep the choice for this session even if browser storage is blocked.
  }
  for (const listener of accentColorListeners) listener();
}

export function setAccentColor(accent: AccentColor, storage?: WritableStorage): void {
  accentColor = accent;
  applyAccentColor(accent, customAccentHex, customAccentSecondaryHex);
  try {
    writableStorage(storage)?.setItem(ACCENT_COLOR_KEY, accent);
  } catch {
    // Keep the choice for this session even if browser storage is blocked.
  }
  for (const listener of accentColorListeners) listener();
}

function subscribeToAccentColor(listener: () => void): () => void {
  accentColorListeners.add(listener);
  return () => { accentColorListeners.delete(listener); };
}

export function useAccentColor(): AccentColor {
  return useSyncExternalStore(subscribeToAccentColor, currentAccentColor, currentAccentColor);
}

export function useCustomAccentHex(): string {
  return useSyncExternalStore(subscribeToAccentColor, currentCustomAccentHex, currentCustomAccentHex);
}

export function useCustomAccentSecondaryHex(): string | null {
  return useSyncExternalStore(subscribeToAccentColor, currentCustomAccentSecondaryHex, currentCustomAccentSecondaryHex);
}

/** Transcript cards are expanded by default; collapsing is remembered across all conversations. */
export function readCollapseCards(storage?: ReadableStorage): boolean {
  try {
    const value = readableStorage(storage)?.getItem(COLLAPSE_CARDS_KEY);
    return value === "1" || value === "true";
  } catch {
    return false;
  }
}

let collapseCards = readCollapseCards();
const collapseCardsListeners = new Set<() => void>();

export function collapseCardsEnabled(): boolean {
  return collapseCards;
}

export function setCollapseCards(collapsed: boolean, storage?: WritableStorage): void {
  collapseCards = collapsed;
  try {
    writableStorage(storage)?.setItem(COLLAPSE_CARDS_KEY, collapsed ? "1" : "0");
  } catch {
    // Keep the choice for this session even if browser storage is blocked.
  }
  for (const listener of collapseCardsListeners) listener();
}

function subscribeToCollapseCards(listener: () => void): () => void {
  collapseCardsListeners.add(listener);
  return () => { collapseCardsListeners.delete(listener); };
}

export function useCollapseCards(): boolean {
  return useSyncExternalStore(subscribeToCollapseCards, collapseCardsEnabled, collapseCardsEnabled);
}

/** Background conversation completion notifications are enabled by default; opt-out via Settings. */
export function readCompletionNotifications(storage?: ReadableStorage): boolean {
  try {
    const value = readableStorage(storage)?.getItem(COMPLETION_NOTIFICATIONS_KEY);
    if (value === null || value === undefined) return true;
    return value !== "0" && value !== "false";
  } catch {
    return true;
  }
}

let completionNotifications = readCompletionNotifications();
const completionNotificationsListeners = new Set<() => void>();

export function completionNotificationsEnabled(): boolean {
  return completionNotifications;
}

export function setCompletionNotifications(enabled: boolean, storage?: WritableStorage): void {
  completionNotifications = enabled;
  try {
    writableStorage(storage)?.setItem(COMPLETION_NOTIFICATIONS_KEY, enabled ? "1" : "0");
  } catch {
    // Keep the choice for this session even if browser storage is blocked.
  }
  for (const listener of completionNotificationsListeners) listener();
}

function subscribeToCompletionNotifications(listener: () => void): () => void {
  completionNotificationsListeners.add(listener);
  return () => { completionNotificationsListeners.delete(listener); };
}

export function useCompletionNotifications(): boolean {
  return useSyncExternalStore(
    subscribeToCompletionNotifications,
    completionNotificationsEnabled,
    completionNotificationsEnabled,
  );
}

/** Completion notifications are silent unless sound is explicitly enabled. */
export function readCompletionNotificationSound(storage?: ReadableStorage): boolean {
  try {
    const value = readableStorage(storage)?.getItem(COMPLETION_NOTIFICATION_SOUND_KEY);
    return value === "1" || value === "true";
  } catch {
    return false;
  }
}

let completionNotificationSound = readCompletionNotificationSound();
const completionNotificationSoundListeners = new Set<() => void>();

export function completionNotificationSoundEnabled(): boolean {
  return completionNotificationSound;
}

export function setCompletionNotificationSound(enabled: boolean, storage?: WritableStorage): void {
  completionNotificationSound = enabled;
  try {
    writableStorage(storage)?.setItem(COMPLETION_NOTIFICATION_SOUND_KEY, enabled ? "1" : "0");
  } catch {
    // Keep the choice for this session even if browser storage is blocked.
  }
  for (const listener of completionNotificationSoundListeners) listener();
}

function subscribeToCompletionNotificationSound(listener: () => void): () => void {
  completionNotificationSoundListeners.add(listener);
  return () => { completionNotificationSoundListeners.delete(listener); };
}

export function useCompletionNotificationSound(): boolean {
  return useSyncExternalStore(
    subscribeToCompletionNotificationSound,
    completionNotificationSoundEnabled,
    completionNotificationSoundEnabled,
  );
}
