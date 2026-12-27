import { X } from "lucide-react";
import { t } from "../../i18n";
import type { ExtensionUIRequest } from "../../services/composerCommands";
import { pluginText } from "./prompt-input/pluginText";
import "./composer-commands.css";

export function ComposerNotice({ text, severity = "info", onClose }: {
  text: string; severity?: ExtensionUIRequest["notifyType"]; onClose: () => void;
}) {
  const error = severity === "error";
  return <div className={`prompt-command-notice${error ? " is-error" : ""}`} data-severity={severity} role={error ? "alert" : "status"}>
    <pre dir="auto">{pluginText(text).split(/(https?:\/\/[^\s]+)/g).map((part, index) => /^https?:\/\//.test(part)
      ? <a key={index} href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part)}</pre>
    <button type="button" className="prompt-command-notice-close" onClick={onClose} aria-label={t("关闭提示")}><X size={13} /></button>
  </div>;
}
