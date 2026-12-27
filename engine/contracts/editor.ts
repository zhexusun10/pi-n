// Ephemeral, scoped composer messages. Offsets use UTF-16, as in Pi and the DOM.
export interface Draft {
  text: string;
  start: number;
  end: number;
  revision: string;
  client: string;
  sequence: number;
}

export type Candidate = { label: string; value: string; description?: string };
export type EditorRequest = Draft & (
  | { kind: 'sync' }
  | { kind: 'key'; data: string }
  | { kind: 'suggest'; force?: boolean; base?: { prefix: string; items: Candidate[] } }
  | { kind: 'apply'; token: string; index: number }
);
export type EditorResult = {
  consumed?: boolean;
  data?: string;
  edit?: { text: string; caret: number };
  suggestions?: { token: string; items: Candidate[] };
  cancelled?: boolean;
  error?: string;
};
