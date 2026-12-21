// Private Rust mailbox codec (backend/src/engine/mailbox.rs). Pi's RPC and
// SDK see only the standard string message and optional steer/followUp lane.
import { isQueueRequestId } from './contracts/planner-steer.ts';

const prefix = '\0pi-n-v1:';

export type MailboxInput =
  | { kind: 'text'; text: string; literal: boolean }
  | { kind: 'queue'; text: string; literal: boolean; requestId: string; planner: boolean };

export type MailboxAction = { kind: 'send' | 'withdraw'; requestId: string };

type MailboxFrame = MailboxInput
  | MailboxAction
  | { kind: 'refresh' }
  | { kind: 'promote'; binding: unknown };

// Decode once on admission. The body of a frame is always opaque, even if
// the user pasted a complete frame or an extension later submits it again.
export function decodeMailboxFrame(text: string): MailboxFrame | undefined {
  if (!text.startsWith(prefix)) return;
  const frame = JSON.parse(text.slice(prefix.length));
  switch (frame?.kind) {
    case 'text':
    case 'queue':
      if (typeof frame.text !== 'string' || typeof frame.literal !== 'boolean') break;
      if (frame.kind === 'queue' && (!isQueueRequestId(frame.requestId) || typeof frame.planner !== 'boolean')) {
        throw new Error('Invalid Pi queue receipt');
      }
      return frame;
    case 'send':
    case 'withdraw':
      if (!isQueueRequestId(frame.requestId)) break;
      return frame;
    case 'refresh':
      return frame;
    case 'promote':
      if (!frame.binding || typeof frame.binding !== 'object') break;
      return frame;
  }
  throw new Error('Invalid Pi mailbox frame');
}
