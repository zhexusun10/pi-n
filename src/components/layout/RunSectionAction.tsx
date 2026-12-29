import { useState } from "react";
import { Check, FolderInput, FolderOutput, Plus } from "lucide-react";
import { t } from "../../i18n";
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
