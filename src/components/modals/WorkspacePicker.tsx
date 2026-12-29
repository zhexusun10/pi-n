import { useId, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useIsPresent, usePresenceData, useReducedMotion } from "motion/react";
import { ArrowRight, ArrowUp, ChevronRight, Folder, House, Loader2, Pencil, X } from "lucide-react";
import { t } from "../../i18n";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { FolderPage } from "../../services/apiContract.generated";
import { repositoryApi } from "../../services/backend/repositories";
import type { WorkspaceDirectory } from "../../types";
import { ConfirmSurface } from "./ConfirmSurface";
import "./workspace-picker.css";

interface Props {
  onSelect: (directory: WorkspaceDirectory) => void;
  onClose: () => void;
}

interface FolderVisit {
  page: FolderPage;
  scrollTop: number;
}

function FolderList({ visit, onEnter, onMore }: {
  visit: FolderVisit;
  onEnter: (path: string, scrollTop: number) => void;
  onMore: () => void;
}) {
  const { page, scrollTop } = visit;
  const list = useRef<HTMLDivElement>(null);
  const present = useIsPresent();
  useLayoutEffect(() => {
    if (present && list.current) list.current.scrollTop = scrollTop;
  }, [present, scrollTop]);
  // The outgoing list needs the direction of this navigation, not its own arrival.
  const back = usePresenceData() === true;
  const reduceMotion = useReducedMotion();
  return <motion.div ref={list} className="folder-list" inert={!present}
    initial={{ x: back ? "-100%" : "100%" }} animate={{ x: "0%" }}
    exit={{ x: back ? "100%" : "-100%" }}
    transition={{ duration: reduceMotion ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}>
    {page.folders.map(folder => (
      <button type="button" key={folder.name} onClick={() => onEnter(folder.path, list.current?.scrollTop ?? 0)}>
        <Folder size={18} /><bdi>{folder.name}</bdi><ChevronRight size={15} />
      </button>
    ))}
    {page.more && <button type="button" onClick={onMore}>
      {t("加载更多文件夹")}
    </button>}
    {!page.folders.length && <p>{t("没有子文件夹")}</p>}
  </motion.div>;
}

export default function WorkspacePicker({ onSelect, onClose }: Props) {
  const titleId = useId();
  const present = useIsPresent();
  const request = useRef<AbortController | null>(null);
  const [visit, setVisit] = useState<FolderVisit>();
  const page = visit?.page;
  const parents = useRef<FolderVisit[]>([]);
  const [back, setBack] = useState(false);
  const [editPath, setEditPath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const editing = editPath !== null;

  const perform = async (task: (signal: AbortSignal) => Promise<void>) => {
    request.current?.abort();
    const controller = request.current = new AbortController();
    setBusy(true);
    setError("");
    try {
      await task(controller.signal);
    } catch {
      if (!controller.signal.aborted) setError(t("无法打开文件夹，请检查路径和访问权限。"));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  // Both endpoints return canonical host paths. A cached visit must never
  // authorize paging through or adding a different directory after a relink.
  const sameFolder = (expected: string, actual: string) => {
    if (expected === actual) return true;
    setError(t("文件夹路径已更改，请重新选择文件夹。"));
    return false;
  };

  const browse = useStableCallback((path?: string, options: { parent?: FolderVisit; after?: string } = {}) =>
    perform(async signal => {
      const next = await repositoryApi.browseFolders(path, options.after, signal);
      if (signal.aborted) return;
      if (options.after && visit) {
        if (!sameFolder(visit.page.path, next.path)) return;
        setVisit({ ...visit, page: { ...next, folders: [...visit.page.folders, ...next.folders] } });
        return;
      }
      // Keep only the current descent. A path jump or a link resolved to a
      // different parent starts a new trail. Adding always checks the host.
      if (options.parent && next.parent === options.parent.page.path) {
        parents.current.push(options.parent);
      } else {
        parents.current = [];
      }
      setVisit({ page: next, scrollTop: 0 });
      setBack(!path || path === page?.parent);
      setEditPath(null);
    }));

  const up = () => {
    if (!page?.parent || busy) return;
    const previous = parents.current.at(-1);
    if (previous?.page.path !== page.parent) return void browse(page.parent);
    parents.current.pop();
    setError("");
    setBack(true);
    setVisit(previous);
  };

  useLayoutEffect(() => {
    if (!present) return;
    parents.current = [];
    setVisit(undefined);
    setEditPath(null);
    void browse();
    return () => request.current?.abort();
  }, [present, browse]);

  const close = () => {
    request.current?.abort();
    onClose();
  };
  const add = () => {
    if (!page || busy || editing) return;
    // Resolve the selected path again: a directory may have disappeared since browsing.
    void perform(async signal => {
      const directory = await repositoryApi.inspectWorkspace(page.path, signal);
      if (signal.aborted) return;
      if (!directory) setError(t("无法加载该路径为有效工作区。"));
      else if (sameFolder(page.path, directory.path)) onSelect(directory);
    });
  };

  return <ConfirmSurface role="dialog" titleId={titleId} className="workspace-picker" onClose={close}>
    <header className="confirm-texts"><h4 id={titleId}>{t("添加工作区")}</h4></header>
    {editing ? (
      <form className="folder-toolbar" onSubmit={event => {
        event.preventDefault();
        if (editPath.trim() && !busy) void browse(editPath.trim());
      }}>
        <input aria-label={t("主机上的文件夹路径")} value={editPath} autoFocus onFocus={e => e.target.select()}
          autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false} readOnly={busy}
          onChange={e => { setEditPath(e.target.value); setError(""); }} />
        <button type="submit" aria-label={t("前往文件夹")} disabled={busy || !editPath.trim()}><ArrowRight size={18} /></button>
        <button type="button" aria-label={t("取消")} disabled={busy}
          onClick={() => { setEditPath(null); setError(""); }}><X size={18} /></button>
      </form>
    ) : (
      <div className="folder-toolbar">
        <button type="button" aria-label={t("主目录")} disabled={busy} onClick={() => void browse()}><House size={17} /></button>
        <button type="button" aria-label={t("上一级文件夹")} disabled={busy || !page?.parent}
          onClick={up}><ArrowUp size={18} /></button>
        <button type="button" className="folder-path" aria-label={t("前往文件夹")} title={page?.path}
          disabled={busy} onClick={() => { setEditPath(page?.path ?? ""); setError(""); }}>
          <span dir="rtl"><bdi dir="ltr">{page?.path ?? t("前往文件夹")}</bdi></span><Pencil size={13} />
        </button>
      </div>
    )}
    {error && <small role="alert">{error}</small>}
    <div className="folder-viewport" aria-busy={busy} inert={busy || editing}>
      {visit && <AnimatePresence initial={false} custom={back}>
        <FolderList key={visit.page.path} visit={visit}
          onEnter={(path, scrollTop) => void browse(path, { parent: { page: visit.page, scrollTop } })}
          onMore={() => void browse(visit.page.path, { after: visit.page.folders.at(-1)?.name })} />
      </AnimatePresence>}
    </div>
    <div className="confirm-actions">
      {busy && <Loader2 role="status" aria-label={t("正在加载…")} size={17} className="sidebar-btn-spin" />}
      <button type="button" className="cancel-btn" onClick={close}>{t("取消")}</button>
      <button type="button" className="primary-btn" disabled={busy || !page || editing} onClick={add}>{t("添加")}</button>
    </div>
  </ConfirmSurface>;
}
