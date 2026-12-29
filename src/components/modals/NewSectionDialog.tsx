import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion, useIsPresent, useReducedMotion } from "motion/react";
import { isReservedSectionName } from "../../features/conversation/sidebarGroups";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { t } from "../../i18n";
import { dialogVeilMotion, largeDialogMotion } from "./dialogMotion";

export default function NewSectionDialog({ names, onCreate, onClose }: {
  names: string[];
  onCreate: (name: string) => void;
  onClose: () => void;
}) {
  const reduceMotion = useReducedMotion();
  const isPresent = useIsPresent();
  const [value, setValue] = useState("");
  const restoreOpenerRef = useRef(true);
  // Reopening during the exit can reuse this instance and its cancelled draft.
  useLayoutEffect(() => {
    if (!isPresent) return;
    restoreOpenerRef.current = true;
    setValue("");
  }, [isPresent]);
  const name = value.trim();
  const error = isReservedSectionName(name) ? t("这是系统分组名称，请换一个名称。")
    : names.includes(name) ? t("已有同名分区") : "";
  const titleId = useId();
  const ref = useDialogFocus<HTMLFormElement>({ open: true, onClose, initialFocus: "input", restoreOpenerRef });
  return createPortal(
    <div className="modal-backdrop subtle-backdrop confirm-backdrop" inert={!isPresent}
      style={!isPresent ? { pointerEvents: "none" } : undefined}
      onMouseDown={e => { if (e.target === e.currentTarget && isPresent) onClose(); }}>
      <motion.div className="modal-backdrop-tint" aria-hidden="true" {...dialogVeilMotion(reduceMotion)} />
      <motion.form ref={ref} className="confirm-dialog run-section-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}
        {...largeDialogMotion(reduceMotion)}
        onSubmit={event => {
          event.preventDefault();
          if (!isPresent || !name || error) return;
          // Only cancellation returns to the opener. A move relocates the card.
          restoreOpenerRef.current = false;
          onCreate(name);
        }}>
        <header className="confirm-texts"><h4 id={titleId}>{t("新建分区")}</h4></header>
        <label className="confirm-texts">{t("分区名称")}
          <input value={value} maxLength={64} autoComplete="off" aria-invalid={!!error} onChange={e => setValue(e.target.value)} />
        </label>
        {error && <small role="alert">{error}</small>}
        <div className="confirm-actions">
          <button type="button" className="cancel-btn" onClick={onClose}>{t("取消")}</button>
          <button type="submit" className="primary-btn" disabled={!name || !!error}>{t("创建并移入")}</button>
        </div>
      </motion.form>
    </div>, document.body,
  );
}
