import { useState, type KeyboardEvent, type MouseEvent } from "react";
import { ChevronDown, Ellipsis, Trash2 } from "lucide-react";
import { useIsPresent } from "motion/react";
import { t } from "../../i18n";
import { ContextMenu, contextMenuAnchor, type ContextMenuAnchor } from "../ui/context-menu";

interface Props {
  label: string;
  collapsed: boolean;
  onToggle: () => void;
  onDelete?: (name: string) => void;
  onManageHooks?: () => void;
  empty?: boolean;
}

export function RunGroupHeading({ label, collapsed, onToggle, onDelete, onManageHooks, empty }: Props) {
  const [menu, setMenu] = useState<(ContextMenuAnchor & { fromButton?: boolean }) | null>(null);
  // AnimatePresence retains exiting children for one more render. Remove the
  // heading's box before the sidebar measures the cards' final positions.
  if (!useIsPresent()) return null;
  if (empty && onManageHooks) {
    return <h3 className="run-group-heading" aria-label={label}>
      <button type="button" className="run-group-toggle" aria-label={t("管理 Ambient Hook")}
        aria-haspopup="dialog" onClick={onManageHooks}>
        <span>{label}</span><Ellipsis size={14} aria-hidden="true" />
      </button>
    </h3>;
  }
  const openMenu = (event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>) => {
    const anchor = contextMenuAnchor(event);
    if (anchor) setMenu(anchor);
  };
  return (
    <h3 className="run-group-heading" aria-label={label}>
      <button type="button" className="run-group-toggle" aria-expanded={!collapsed} onClick={onToggle}
        onContextMenu={onDelete && openMenu} onKeyDown={onDelete && openMenu}>
        <span>{label}</span><ChevronDown size={12} aria-hidden="true" />
      </button>
      {onManageHooks && (
        <button type="button" className="run-group-more" aria-label={t("管理 Ambient Hook")}
          aria-haspopup="dialog" onClick={onManageHooks}>
          <Ellipsis size={14} aria-hidden="true" />
        </button>
      )}
      {onDelete && (
        <button type="button" className="run-group-more" aria-label={t("分区「{0}」的更多操作", label)}
          aria-haspopup="menu" aria-expanded={!!menu} onContextMenu={openMenu} onKeyDown={openMenu}
          onClick={event => {
            const anchor = contextMenuAnchor(event);
            setMenu(menu || !anchor ? null : { ...anchor, fromButton: true });
          }}>
          <Ellipsis size={14} aria-hidden="true" />
        </button>
      )}
      {onDelete && menu && (
        <ContextMenu anchor={menu} placement={menu.fromButton ? "above-trigger" : "at-point"}
          label={label} onClose={() => setMenu(null)}>
          <button type="button" role="menuitem" tabIndex={-1} className="context-menu-item danger"
            onClick={() => onDelete(label)}>
            <Trash2 size={14} />{t("删除分区")}
          </button>
        </ContextMenu>
      )}
    </h3>
  );
}
