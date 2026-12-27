import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t, localizeError } from "../../i18n";
import { useStableCallback } from "../../hooks/useStableCallback";
import { conversationApi } from "../../services/backend/conversation";
import type { ExtensionUIRequest, InteractionKind } from "../../services/composerCommands";
import { ComposerNotice } from "./ComposerNotice";
import { ExtensionCommandUI } from "./ExtensionCommandUI";

export type SessionEditor = { text: string; locked: boolean; revision?: string; write: (text: string, caret?: number) => void };

// A session request can arrive before the first command or after the last
// one completed. Unmounting a view must not cancel another view's dialog.
export function SessionInteraction({ receipt, request, editor, active, kind }: {
  receipt: string; request: ExtensionUIRequest; editor: SessionEditor; active: boolean; kind: InteractionKind;
}) {
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const pending = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const respond = useStableCallback(async (answer: Record<string, unknown>) => {
    if (!active || pending.current || done) return;
    pending.current = true;
    try {
      await conversationApi.respondSessionUi(receipt, answer);
      if (mounted.current) setDone(true);
    } finally { pending.current = false; }
  });
  const dismiss = useStableCallback(() => {
    void respond({}).catch(reason => { if (mounted.current) setError(localizeError(String(reason))); });
  });
  const matches = !!request.editorRevision && request.editorRevision === editor.revision;
  const write = useStableCallback(() => {
    if (!active || pending.current || done || editor.locked || document.hidden) return;
    const text = request.text ?? "";
    if (matches || !editor.text) editor.write(text, request.caret);
    else editor.write(text ? editor.text + "\n" + text : editor.text);
    dismiss();
  });
  useEffect(() => {
    if (!active || done || error || kind !== "write") return;
    if ((!editor.text || matches) && !editor.locked) write();
  }, [active, done, error, kind, editor.text, editor.locked, matches, write]);
  useEffect(() => {
    if (!active || done || error || kind !== "notice" || (request.notifyType && request.notifyType !== "info")) return;
    const timer = setTimeout(dismiss, 6000);
    return () => clearTimeout(timer);
  }, [active, done, error, kind, request.notifyType, dismiss]);
  if (done) return null;
  if (kind === "dialog") {
    return <ExtensionCommandUI active={active} request={request} respond={(_, answer) => respond(answer)} />;
  }
  if (!active) return null;
  if (error) return <ComposerNotice text={error} severity="error" onClose={dismiss} />;
  if (kind === "notice") {
    return <ComposerNotice text={request.message ?? ""} severity={request.notifyType} onClose={dismiss} />;
  }
  if (!editor.text || matches || editor.locked || pending.current) return null;
  return <section className="prompt-command-ui">
    <strong>{t("扩展请求修改输入框")}</strong>
    <p>{request.text}</p>
    <div className="prompt-command-options">
      <button type="button" onClick={write}>{t("追加到草稿")}</button>
      <button type="button" className="prompt-command-cancel" onClick={dismiss}>{t("取消")}</button>
    </div>
  </section>;
}
