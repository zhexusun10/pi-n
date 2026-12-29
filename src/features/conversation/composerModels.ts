import { createContext } from "react";
import type { ConversationCursor } from "./domain/composerTarget";
import type { Config, ModelRole, PlanMode, RoleModelConfig, Snapshot, ThinkingLevel } from "../../types";

export interface ComposerScope { runId?: string; node?: string; role: ModelRole }
export type ComposerModelPatch = RoleModelConfig | { model?: never; thinkingLevel: ThinkingLevel };
export interface HookAuthorOptions {
  preserveLandingDraft: boolean;
  separateWriter: boolean;
  directCursor?: ConversationCursor;
}
export interface HookConversationIndex {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => {
    workspaceRuns: Record<string, string[]>;
    archivedRuns: string[];
    runLabels: Record<string, string>;
    runModes: Record<string, PlanMode>;
  };
}
export const ComposerModels = createContext<{
  config: Config;
  snapshot: Pick<Snapshot, "planType" | "nodes">;
  envOverrides: Record<string, string>;
  ready?: boolean;
  navigationPending?: boolean;
  compileError?: string;
  save: (scope: ComposerScope, settings: ComposerModelPatch) => Promise<void>;
  supportsAmbientHooks?: boolean;
  hookIndex?: HookConversationIndex;
  openHookRun?: (id: string) => void;
  authorHook?: (prompt: string, sourceRunId: string | undefined, options: HookAuthorOptions) => boolean | Promise<boolean>;
  rename?: (runId: string, title: string) => Promise<void>;
} | null>(null);
