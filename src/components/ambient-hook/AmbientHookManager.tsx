import { useCallback, useContext, useId, useRef, useState } from "react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { ArrowUpRight, ChevronRight, Files, Folder, History, LoaderCircle, Pause, Play, Plus, Radio, Search, Trash2, X } from "lucide-react";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { t } from "../../i18n";
import type { ProjectHook } from "../../services/ambientHook";
import { ComposerModels } from "../../services/composerCommands";
import { runtimeService } from "../../services/runtime";
import { notifyHookActivity, notifyHookRunChanges } from "../../services/runtimeEvents";
import { LazyConfirmModal } from "../modals/lazyDialogs";
import { LazyAmbientHookDialog } from "./LazyAmbientHookDialog";
import { COLLAPSIBLE_BODY_FRAME_EVENT, CollapsibleCardBody } from "../CollapsibleCardBody";
import { dialogVeilMotion, largeDialogMotion } from "../modals/dialogMotion";
import { ArtifactFiles } from "./AmbientHookArtifacts";
import { Activity, HookHistory, HookStatusBadge, listenerWarning } from "./HookStatusCard";
import { useHookArtifacts, useHookGroups } from "./useHookGroups";

const filters = { all: "全部", active: "已启用", paused: "已暂停", attention: "需关注", finished: "已完成" };
type Filter = keyof typeof filters;
const filterKeys = Object.keys(filters) as Filter[];
const slide = { duration: 0.24, ease: [0.22, 1, 0.36, 1] } as const;
type WriteState = "pausing" | "deleting" | "deleted" | "pauseFailed" | "deleteFailed" | "deleteBusy";

function needsAttention(hook: ProjectHook) {
  return hook.status === "invalid" || hook.status === "degraded" ||
    (hook.status === "active" && (hook.activity?.[0]?.status === "failed" || hook.listenerRuntime?.some(listenerWarning)));
}

function matches(hook: ProjectHook, filter: Filter) {
  return filter === "all" || (filter === "attention" ? needsAttention(hook) : hook.status === filter);
}

// Keep the disclosure and its details together when opening a row near the
// bottom. Don't scroll the user's reading position on later activity updates.
function revealDetails(panel: HTMLDivElement | null) {
  const row = panel?.parentElement;
  if (!row) return;
  const reveal = () => row.scrollIntoView({ block: "nearest" });
  reveal();
  row.addEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, reveal);
  return () => row.removeEventListener(COLLAPSIBLE_BODY_FRAME_EVENT, reveal);
}

function HookFiles({ repository, id }: { repository: string; id: string }) {
  const { groups, visible, failed, retry } = useHookArtifacts(repository, id);
  if (!visible) return <p role="status">{t("正在加载 Hook…")}</p>;
  if (failed || !groups.length) return <div className="ambient-hook-read-error" role="alert">
    {t("无法读取 Hook 产物。")}<button type="button" onClick={retry}>{t("重试")}</button>
  </div>;
  return <ArtifactFiles group={groups[0]} />;
}

function HookDetails({ hook, repository, openRun }: {
  hook: ProjectHook; repository: string; openRun: (id: string) => void;
}) {
  const [files, setFiles] = useState(false);
  const reduceMotion = useReducedMotion();
  const indicator = useId();
  const { authorRunId, activity = [] } = hook;
  return <div className="hook-manager-details">
    {hook.error && <p className="hook-manager-problem">{hook.error}</p>}
    {hook.listenerRuntime?.map(listenerWarning).map(warning =>
      warning && <p className="hook-manager-warning" key={warning}>{warning}</p>)}
    <div className="hook-manager-actions">
      {[false, true].map(showFiles => <button type="button" key={String(showFiles)} aria-pressed={files === showFiles}
        onClick={() => setFiles(showFiles)}>
        {files === showFiles && <motion.i aria-hidden="true" layoutId={reduceMotion ? undefined : indicator} transition={slide} />}
        {showFiles ? <Files size={14} /> : <History size={14} />}{showFiles ? t("查看文件") : t("最近活动")}
      </button>)}
      {authorRunId ? <button type="button" onClick={() => openRun(authorRunId)}>
        {t("打开编写对话")}<ArrowUpRight size={14} />
      </button> : <span className="hook-manager-no-author">{t("编写对话已删除或不可用")}</span>}
    </div>
    <div className="hook-manager-pane" key={files ? "files" : "activity"}>
      {files ? <HookFiles repository={repository} id={hook.id} />
        : activity.length ? <HookHistory activity={activity} openRun={openRun} />
        : <p>{t("暂无触发记录")}</p>}
    </div>
  </div>;
}

export default function AmbientHookManager({ repository, onClose }: { repository: string; onClose: () => void }) {
  const present = useIsPresent();
  const reduceMotion = useReducedMotion();
  const { authorHook, openHookRun } = useContext(ComposerModels) ?? {};
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<{ id: string; name: string } | null>(null);
  const filterId = useId();
  const [filter, setFilter] = useState<Filter>("all");
  const [listSlide, setListSlide] = useState({ key: 0, x: 12 });
  const [query, setQuery] = useState("");
  // A single registration can show its activity without an extra click.
  const [expanded, setExpanded] = useState<string | null>();
  const [writes, setWrites] = useState(() => new Map<string, WriteState>());
  const list = useRef<HTMLDivElement>(null);
  const restoreOpenerRef = useRef(true);
  const dialog = useDialogFocus<HTMLElement>({ open: true, onClose, initialFocus: "h2", restoreOpenerRef });
  const load = useCallback((signal: AbortSignal) => runtimeService.ambientHookList(repository, signal), [repository]);
  const { groups: registered, visible, failed, retry, refreshing, confirmedPause, refresh } = useHookGroups(load);
  // An older in-flight read must not bring a confirmed deletion back.
  const groups = registered.filter(hook => writes.get(hook.id) !== "deleted");
  const term = query.trim().toLowerCase();
  const results = groups.filter(hook => !term || hook.name?.toLowerCase().includes(term) || hook.id.includes(term));
  const shown = results.filter(hook => matches(hook, filter));

  const openRun = (id: string) => {
    restoreOpenerRef.current = false;
    onClose();
    openHookRun?.(id);
  };
  const togglePause = async (hook: ProjectHook) => {
    const { id, status } = hook;
    setWrites(prev => new Map(prev).set(id, "pausing"));
    try {
      const result = await runtimeService.setAmbientHookPaused(repository, id, status !== "paused");
      refresh(id, result.paused);
      setWrites(prev => { const next = new Map(prev); next.delete(id); return next; });
    } catch {
      setWrites(prev => new Map(prev).set(id, "pauseFailed"));
    }
  };
  const removeHook = async (id: string) => {
    setWrites(prev => new Map(prev).set(id, "deleting"));
    try {
      const result = await runtimeService.deleteAmbientHook(repository, id);
      if (!result.deleted) {
        setWrites(prev => new Map(prev).set(id, result.busy ? "deleteBusy" : "deleteFailed"));
        return;
      }
    } catch {
      // File cleanup can fail after the receiver has already stopped.
      notifyHookActivity(id);
      setWrites(prev => new Map(prev).set(id, "deleteFailed"));
      return;
    }
    setWrites(prev => new Map(prev).set(id, "deleted"));
    notifyHookActivity(id);
    notifyHookRunChanges();
  };

  return <>
    <div className="modal-backdrop subtle-backdrop ambient-hook-backdrop" inert={!present || creating || !!confirmDelete}
      style={creating ? { visibility: "hidden" } : undefined}
      onMouseDown={event => { if (present && event.target === event.currentTarget) onClose(); }}>
      <motion.div className="modal-backdrop-tint" aria-hidden="true" {...dialogVeilMotion(reduceMotion)} />
      <motion.section ref={dialog} className="modal surface-modal ambient-hook-dialog hook-manager" data-compact={groups.length < 4}
        role="dialog" aria-modal="true" aria-label={t("管理 Ambient Hook")} tabIndex={-1} {...largeDialogMotion(reduceMotion)}>
        <header>
          <span className="ambient-hook-mark"><Radio size={20} /></span>
          <div>
            <h2 tabIndex={-1}>{t("管理 Ambient Hook")}</h2>
            <p><Folder size={12} /><span dir="auto">{repository}</span></p>
          </div>
          {authorHook && <button type="button" className="primary" onClick={() => setCreating(true)}>
            <Plus size={15} />{t("新建 Hook")}
          </button>}
          <button type="button" className="icon-button" aria-label={t("关闭弹窗")} onClick={onClose}><X size={18} /></button>
        </header>
        <div className="hook-manager-toolbar">
          <motion.div className="hook-manager-filters" layoutScroll>
            {filterKeys.map((key, index) => <button key={key} type="button" aria-pressed={filter === key}
              onClick={() => {
                setFilter(key);
                const next = results.filter(hook => matches(hook, key));
                if (next.length === shown.length && next.every((hook, i) => hook === shown[i])) return;
                const x = index < filterKeys.indexOf(filter) ? -12 : 12;
                setListSlide(prev => ({ key: prev.key + 1, x }));
                list.current?.scrollTo(0, 0);
              }}>
              {t(filters[key])}<span>{results.filter(hook => matches(hook, key)).length}</span>
              {filter === key && <motion.i aria-hidden="true" layoutId={reduceMotion ? undefined : filterId} transition={slide} />}
            </button>)}
          </motion.div>
          <label className="hook-manager-search">
            <Search size={14} />
            <input type="search" aria-label={t("搜索 Hook")} placeholder={t("搜索 Hook")} value={query}
              onChange={event => { setQuery(event.target.value); list.current?.scrollTo(0, 0); }}
              onKeyDown={event => {
                if (event.key === "Escape" && query && !event.nativeEvent.isComposing) {
                  event.stopPropagation(); event.preventDefault(); setQuery("");
                }
              }} />
          </label>
        </div>
        {failed && <div className="ambient-hook-read-error" role="alert">
          {t("无法加载 Hook，请重试。")}<button type="button" disabled={refreshing} onClick={retry}>{t("重试")}</button>
        </div>}
        <motion.div className="hook-manager-list" ref={list} layoutScroll>
          {!visible ? <div className="hook-manager-empty" role="status"><LoaderCircle size={18} className="spin" />{t("正在加载 Hook…")}</div>
            : !failed && !shown.length && <div className="hook-manager-empty" role="status">
              {groups.length ? t("没有匹配的 Hook") : <>
                <strong>{t("此项目暂无 Hook")}</strong><p>{t("编写完成后，Hook 会在这里显示。")}</p>
              </>}
            </div>}
          <AnimatePresence key={listSlide.key} mode="popLayout">
            {shown.map((hook, index) => {
              const { id, status, activity } = hook;
              const name = hook.name || `Ambient Hook · ${id.slice(0, 8)}`;
              const open = expanded === undefined ? groups.length === 1 : expanded === id;
              const paused = status === "paused";
              const operation = writes.get(id);
              const pausing = operation === "pausing" || confirmedPause(id) !== undefined;
              const deleting = operation === "deleting";
              const busy = pausing || deleting;
              const problem = hook.error || hook.listenerRuntime?.map(listenerWarning).find(Boolean);
              return <motion.section className="hook-manager-item" key={id} aria-label={name}
                layout={reduceMotion ? false : "position"} layoutDependency={shown.length}
                initial={reduceMotion ? false : { opacity: 0, x: listSlide.x }}
                animate={{ opacity: 1, x: 0, transition: { ...slide, delay: reduceMotion ? 0 : Math.min(index, 4) * 0.022 } }}
                exit={reduceMotion ? undefined : { opacity: 0, x: -10, transition: { duration: 0.14 } }}
                transition={{ layout: slide }}>
                <div className="hook-manager-row">
                  <button type="button" className="hook-manager-toggle" aria-expanded={open} aria-label={name}
                    onClick={() => setExpanded(open ? null : id)}>
                    <ChevronRight size={15} />
                    <span className="hook-manager-summary">
                      <span className="hook-manager-name"><strong dir="auto">{name}</strong>
                        <HookStatusBadge key={status} status={failed && status !== "finished" ? "stale" : status} />
                      </span>
                      {problem && !open ? <span className={hook.error ? "hook-manager-problem" : "hook-manager-warning"}>{problem}</span>
                        : activity?.length ? <Activity item={activity[0]} />
                        : <span>{open ? `ID · ${id}` : paused ? t("已停止接收新事件。") : t("暂无触发记录")}</span>}
                    </span>
                  </button>
                  {(paused || status === "active" || status === "degraded" || pausing) &&
                    <button type="button" className="hook-manager-pause" aria-busy={pausing} disabled={failed || busy}
                      aria-description={paused ? t("恢复接收新事件") : t("停止接收新事件，不中断已开始的任务")}
                      onClick={() => void togglePause(hook)}>
                      {pausing ? <LoaderCircle size={14} className="spin" /> : paused ? <Play size={14} /> : <Pause size={14} />}
                      {paused ? t("恢复") : t("暂停")}
                    </button>}
                  <button type="button" className="icon-button hook-manager-delete" aria-label={t("删除 Hook「{0}」", name)}
                    aria-haspopup="dialog" aria-busy={deleting} disabled={failed || busy} onClick={() => setConfirmDelete({ id, name })}>
                    {deleting ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />}
                  </button>
                </div>
                {operation === "pauseFailed" && <p role="alert">{t("未能更新 Hook 状态，请重试。")}</p>}
                {operation === "deleteBusy" && <p role="alert">{t("Hook 正在处理事件，请等处理结束后再删除。")}</p>}
                {operation === "deleteFailed" && <p role="alert">{t("未能删除 Hook，请检查文件占用和权限后重试。")}</p>}
                <div inert={!open} ref={open ? revealDetails : undefined}>
                  <CollapsibleCardBody expanded={open}>{() =>
                    <HookDetails hook={hook} repository={repository} openRun={openRun} />}
                  </CollapsibleCardBody>
                </div>
              </motion.section>;
            })}
          </AnimatePresence>
        </motion.div>
      </motion.section>
    </div>
    <AnimatePresence>
      {confirmDelete && <LazyConfirmModal key="delete-hook" config={{
        title: t("删除 Hook"),
        message: t("确定删除 Hook「{0}」吗？", confirmDelete.name),
        detail: t("将永久删除该 Hook 的触发记录和整个专属目录，包括配置、脚本、输出和本地数据。已有对话和目录外的文件不受影响。此操作无法撤销。"),
        confirmText: t("删除 Hook"),
        danger: true,
        icon: <Trash2 size={18} />,
        onConfirm: () => void removeHook(confirmDelete.id),
      }} onClose={() => setConfirmDelete(null)} />}
      {creating && authorHook && <LazyAmbientHookDialog repository={repository} direct={false}
        onClose={() => setCreating(false)} onSend={async prompt => {
          const accepted = await authorHook(prompt, undefined, { separateWriter: true, preserveLandingDraft: true });
          if (accepted) { restoreOpenerRef.current = false; onClose(); }
          return accepted;
        }} />}
    </AnimatePresence>
  </>;
}
