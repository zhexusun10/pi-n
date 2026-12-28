import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, useIsPresent } from "motion/react";
import { t, localizeError } from "../../i18n";
import { useStableCallback } from "../../hooks/useStableCallback";
import { conversationApi } from "../../services/backend/conversation";
import { extensionNotice, type ExtensionUIRequest, type InteractionKind } from "../../services/composerCommands";
import { ComposerNotice } from "./ComposerNotice";
import { ExtensionCommandUI } from "./ExtensionCommandUI";

export type SessionEditor = { text: string; locked: boolean; revision?: string; write: (text: string, caret?: number) => void };

// A session request can arrive before the first command or after the last
// one completed. Unmounting a view must not cancel another view's dialog.
export function SessionInteraction({ receipt, request, editor, active, kind }: {
  receipt: string; request: ExtensionUIRequest; editor: SessionEditor; active: boolean; kind: InteractionKind;
}) {
  const [done, setDone] = useState(false);
  const [noticeExited, setNoticeExited] = useState(false);
  const present = useIsPresent();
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
  const notice = kind === "notice" ? extensionNotice(request) : undefined;
  useEffect(() => {
    if (!present || !active || done || error || !notice?.autoDismissMs) return;
    const timer = setTimeout(dismiss, notice.autoDismissMs);
    return () => clearTimeout(timer);
  }, [present, active, done, error, notice?.autoDismissMs, dismiss]);
  if (notice || error) {
    // The acknowledgement and the next session snapshot may arrive in either order.
    if (!active || noticeExited) return null;
    return <AnimatePresence propagate onExitComplete={() => setNoticeExited(true)}>
      {!done && <ComposerNotice text={error || request.message || ""}
        severity={error ? "error" : notice?.severity} onClose={dismiss} />}
    </AnimatePresence>;
  }
  if (done) return null;
  if (kind === "dialog") {
    return <ExtensionCommandUI active={active} request={request} respond={(_, answer) => respond(answer)} />;
  }
  if (!active) return null;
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
