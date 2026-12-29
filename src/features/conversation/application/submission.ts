import type { EditSession } from "./editSession";
import { canonicalUuid, createUuid } from "../../../lib/uuid";
import type { ChatMessage, ImageAttachment } from "../../../types";
import type { ConversationCursor } from "../domain/composerTarget";
import type { CommandOpening, WorkbenchSessionRef } from "../../../services/apiContract.generated";
import type { WorkbenchOpening } from "./workbenchRefs";

export interface SubmissionId {
  readonly cursor?: ConversationCursor;
  readonly requestId: string;
  readonly sentAt: number;
}

export function submissionId(cursor?: ConversationCursor): SubmissionId {
  return { cursor, requestId: createUuid(), sentAt: performance.now() };
}

export type SubmissionResult = boolean | void | Promise<boolean | void>;
type SubmissionKind = "send" | "edit";
export type CaptureSubmissionView = (kind: SubmissionKind | "observe") => { cursor: ConversationCursor; follow: () => void };

/** Both editors and composers capture the operation before preparing inputs.
 * View ownership gates dispatch only. An accepted write still owns its original
 * draft after navigation, while the viewport can independently retire follow. */
export function beginSubmission<T extends object>(kind: SubmissionKind, intent: T,
  isCurrent: () => boolean, captureView?: CaptureSubmissionView | null, observed?: ConversationCursor) {
  const view = captureView?.(kind);
  // A saved plugin may have been observed before the callback completed.
  // Retain that branch while acquiring the actual UI follow effect now.
  const cursor = observed ?? view?.cursor;
  const request = { ...intent, ...submissionId(cursor) };
  let dispatched = false;
  return {
    async dispatch(send: (request: T & SubmissionId) => SubmissionResult) {
      if (dispatched || (cursor?.runId && !cursor.source) || !isCurrent()) return false;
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
  /** The plugin supplied the message. Any remaining draft belongs to the next input. */
  opening?: WorkbenchOpening;
  commandInstance?: string;
  files?: File[];
  images?: ImageAttachment[];
  rawText?: string;
  literalSlash?: boolean;
  displayText?: string;
  mode?: "followUp" | "steer";
  interrupt?: boolean;
}

export type SubmitMessage = (message: string, options: ComposerSubmission) => SubmissionResult;

export function validOpening(turn: CommandOpening, ref?: WorkbenchSessionRef) {
  return typeof turn?.instance === "string" && !!turn.instance && typeof turn.ticket === "string" && !!turn.ticket &&
    (!ref || (turn.instance === ref.workbenchSessionId && canonicalUuid(turn.ticket))) && typeof turn.goal === "string" &&
    (turn.images === undefined || (Array.isArray(turn.images) && turn.images.every(image =>
      image?.type === "image" && typeof image.mimeType === "string" && typeof image.data === "string"))) &&
    (!!turn.goal.trim() || !!turn.images?.length);
}

// An immediate handler and a deferred callback carry the same Pi input.
// Home creates a Run. Direct resumes a particular suspended invocation.
export function commandSubmission(request: ComposerSubmission, opening: CommandOpening, runId?: string,
  ref?: WorkbenchSessionRef): ComposerSubmission {
  const input = { ...request, images: opening.images, literalSlash: true };
  if (runId) return { ...input, requestId: opening.ticket, commandInstance: opening.instance };
  if (!ref || opening.instance !== ref.workbenchSessionId) throw new Error("Missing opening owner");
  return { ...input, opening: { ...opening, sessionBinding: ref.sessionBinding } };
}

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
