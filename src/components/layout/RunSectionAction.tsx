import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion, useIsPresent, useReducedMotion } from "motion/react";
import { Check, FolderInput, FolderOutput, Plus } from "lucide-react";
import { isReservedSectionName } from "../../features/conversation/sidebarGroups";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { t } from "../../i18n";
import { dialogVeilMotion, largeDialogMotion } from "../modals/dialogMotion";
import { ContextMenu, ContextMenuSubmenu, type ContextMenuAnchor } from "../ui/context-menu";

interface Props {
  toolbar?: boolean;
  names: string[];
  ids: string[];
  runSections: Readonly<Record<string, string>>;
  onCreate: (ids: string[]) => void;
  onMove: (ids: string[], name: string | null) => void;
}

/** The selection toolbar opens the same destinations directly, without an extra menu level. */
export function RunSectionAction({ toolbar, names, ids, runSections, onCreate, onMove }: Props) {
  const [anchor, setAnchor] = useState<ContextMenuAnchor | null>(null);
  const label = t("移至分区");
  const disabled = !ids.length || ids.some(id => id.startsWith("pending-"));
  const create = () => onCreate(ids);
  const assigned = new Set(ids.map(id => runSections[id]));
  const choices = <>
    {names.map(name => (
      <button type="button" role="menuitem" tabIndex={-1} className="context-menu-item" key={name}
        data-restore-focus="false" onClick={() => onMove(ids, name)}>
        <span className="run-section-name">{name}</span>
        {assigned.size === 1 && assigned.has(name) && <Check size={13} className="context-menu-check" aria-hidden="true" />}
      </button>
    ))}
    <div className="context-menu-divider" />
    <button type="button" role="menuitem" tabIndex={-1} className="context-menu-item" onClick={create}>
      <Plus size={14} />{t("新建分区")}
    </button>
    {ids.some(id => runSections[id]) && (
      <button type="button" role="menuitem" tabIndex={-1} className="context-menu-item"
        data-restore-focus="false" onClick={() => onMove(ids, null)}>
        <FolderOutput size={14} />{t("移出分区")}
      </button>
    )}
  </>;
  if (toolbar) return <>
    <button type="button" className="icon-tiny-btn" disabled={disabled} title={label} aria-label={label}
      aria-haspopup={names.length ? "menu" : "dialog"} aria-expanded={names.length ? !!anchor : undefined}
      onClick={event => {
        if (!names.length) return create();
        const trigger = event.currentTarget;
        const { left, bottom } = trigger.getBoundingClientRect();
        setAnchor(anchor ? null : { trigger, x: left, y: bottom });
      }}><FolderInput size={17} /></button>
    {anchor && <ContextMenu anchor={anchor} placement="above-trigger" label={label} onClose={() => setAnchor(null)}>
      {choices}
    </ContextMenu>}
  </>;

  const trigger = <><FolderInput size={14} /><span>{label}</span></>;
  return names.length ? (
    <ContextMenuSubmenu label={label} disabled={disabled} triggerContent={trigger}>{choices}</ContextMenuSubmenu>
  ) : (
    <button type="button" role="menuitem" tabIndex={-1} className="context-menu-item" disabled={disabled}
      aria-haspopup="dialog" onClick={create}>{trigger}</button>
  );
}

export function NewSectionDialog({ names, onCreate, onClose }: {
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
