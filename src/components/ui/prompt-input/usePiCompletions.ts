import { useEffect, useMemo, useRef, useState } from "react";
import type { Candidate } from "../../../../engine/contracts/editor";
import type { SuggestionCandidate } from "./shared";
import type { PiEditor } from "./usePiEditor";
import { useStableCallback } from "../../../hooks/useStableCallback";

// The browser only sees labels. The native provider owns item identity,
// replacement rules, multiline edits and the resulting caret.
export function usePiCompletions(editor: PiEditor, enabled: boolean, force: boolean, local: SuggestionCandidate[], prefix: string,
  write: (text: string, caret: number) => void) {
  const { binding, read, revision, send, report } = editor;
  const signature = enabled ? JSON.stringify(local.slice(0, 100).map(({ title, subtitle, value }) =>
    ({ label: title, description: subtitle, value }))) : "";
  const query = useMemo(() => enabled && binding ? { revision, force, prefix, signature } : undefined,
    [enabled, binding, revision, force, prefix, signature]);
  const [offer, setOffer] = useState<{ query: typeof query; items: SuggestionCandidate[] }>();
  const current = useRef(query);
  current.current = query;
  const apply = useStableCallback(async (item: SuggestionCandidate) => {
    if (!item.completion || !query || current.current !== query) return;
    const before = read();
    try {
      const result = await send({ ...before, kind: "apply", ...item.completion });
      if (current.current !== query || document.hidden) return;
      const after = read();
      if (after.revision !== before.revision || before.text !== after.text ||
          after.start !== before.start || after.end !== before.end) return;
      if (result?.error) { report(result.error); return; }
      if (result?.edit && typeof result.edit.text === "string" && Number.isInteger(result.edit.caret)) {
        write(result.edit.text, result.edit.caret);
      }
    } catch (error) { if (current.current === query) report(String(error)); }
  });
  useEffect(() => {
    if (!query) return;
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      const draft = read();
      if (draft.revision !== revision || draft.start !== draft.end) return;
      const base: { prefix: string; items: Candidate[] } | undefined = signature === "[]" ? undefined
        : { prefix: query.prefix, items: JSON.parse(signature) };
      try {
        const reply = await send({ ...draft, kind: "suggest", force, base }, abort.signal);
        if (abort.signal.aborted || current.current !== query || reply?.cancelled) return;
        if (reply?.error) { report(reply.error); return; }
        const result = reply?.suggestions;
        if (!result) { setOffer({ query, items: [] }); return; }
        const { token } = result;
        const items = result.items.map(({ label, value, description }, index): SuggestionCandidate => ({
          id: token + "-" + index, title: label, subtitle: description, value, type: "command",
          completion: { token, index },
        }));
        if (force && items.length === 1) { await apply(items[0]); return; }
        setOffer({ query, items });
      } catch (error) {
        if (!abort.signal.aborted && current.current === query) report(String(error));
      }
    }, force ? 0 : 45);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [query, read, send, report, revision, force, signature, apply]);
  return { items: offer?.query === query ? offer?.items : undefined, apply };
}
