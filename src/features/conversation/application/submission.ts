import type { EditSession } from "./editSession";
import { createUuid } from "../../../lib/uuid";
import type { ChatMessage, ImageAttachment } from "../../../types";
import type { ConversationCursor } from "../domain/composerTarget";

export interface SubmissionId {
  readonly cursor?: ConversationCursor;
  readonly requestId: string;
  readonly sentAt: number;
}

export function submissionId(cursor?: ConversationCursor): SubmissionId {
  return { cursor, requestId: createUuid(), sentAt: performance.now() };
}

export type SubmissionResult = boolean | void | Promise<boolean | void>;
export type CaptureSubmissionView = () => { cursor: ConversationCursor; follow: () => void };

/** Both editors and composers capture the operation before preparing inputs.
 * View ownership gates dispatch only. An accepted write still owns its original
 * draft after navigation, while the viewport can independently retire follow. */
export function beginSubmission<T extends object>(kind: "send" | "edit", intent: T,
  isCurrent: () => boolean, captureView?: CaptureSubmissionView | null) {
  const view = captureView?.();
  const request = { ...intent, ...submissionId(view?.cursor) };
  let dispatched = false;
  return {
    async dispatch(send: (request: T & SubmissionId) => SubmissionResult) {
      if (dispatched || (view && !!view.cursor.runId && !view.cursor.source) || !isCurrent()) return false;
      dispatched = true;
      // A new turn is visible optimistically. An edit keeps its preview in
      // place until the branch is accepted, including through slow conversion.
      if (kind === "send") view?.follow();
      if (await send(request) === false) return false;
      if (kind === "edit") view?.follow();
      return true;
    },
  };
}

export interface ComposerSubmission extends SubmissionId {
  extensionDraftId?: string;
  files?: File[];
  images?: ImageAttachment[];
  rawText?: string;
  literalSlash?: boolean;
  displayText?: string;
  mode?: "followUp" | "steer";
  interrupt?: boolean;
}

export type SubmitMessage = (message: string, options: ComposerSubmission) => SubmissionResult;

// A body hides its managed file references. The task editor and version
// selector supply complete instructions. [] explicitly removes all images.
// Standalone preview bubbles do not dispatch durable commands. The command
// boundary requires both the opening session and the Save click cursor.
interface EditSubmission extends SubmissionId {
  session?: EditSession;
  isCurrent?: () => boolean;
}
export type BodyEdit = EditSubmission & { kind: "body"; images: "keep" | ImageAttachment[] };
export type MessageEdit = BodyEdit | (EditSubmission & (
  | { kind: "task" }
  | { kind: "version"; index: number }
));
export type EditMessage = (message: ChatMessage, text: string, edit: MessageEdit) => SubmissionResult;
