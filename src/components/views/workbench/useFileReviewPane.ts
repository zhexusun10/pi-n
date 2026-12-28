import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { findChangedPath, type FileChangeSelection } from "../../../services/referencedFileChange";
import { useWorkspaceChanges } from "../../../hooks/useWorkspaceChanges";
import type { Execution, FileChangeItem, OpenWorkspaceFileRequest, Snapshot } from "../../../types";

interface Options {
  state: Snapshot;
  node?: string;
  attempts: Execution[];
  working: boolean;
  showing: boolean;
  selection?: FileChangeSelection;
  openFile: (request: OpenWorkspaceFileRequest) => void;
}

/** Both layouts must review/open files from the same durable execution scope,
 * independent of which attempts the transcript has paged in. */
export function useFileReviewPane({ state, node, attempts, working, showing, openFile, selection }: Options) {
  const { refresh, loadMore, ...changes } = useWorkspaceChanges({ state, scopedExecutions: node ? attempts : null, isWorking: working });
  const wasShowing = useRef(showing);
  useEffect(() => {
    if (showing && !wasShowing.current) refresh();
    wasShowing.current = showing;
  }, [showing, refresh]);
  const idsKey = useMemo(() => node ? attempts.map(e => e.id).join("\0") : "", [node, attempts]);
  const scopedExecutionIds = useMemo(() => idsKey ? idsKey.split("\0") : undefined, [idsKey]);
  const runId = state.runId;
  const { summary, orderVersion } = changes;
  const [checked, setChecked] = useState<{
    selection: FileChangeSelection; orderVersion: string; item?: FileChangeItem;
  }>();
  // Only the prefix is refreshed by normal polling. Never insert a row
  // from an older projection into a newer, still paged list.
  const checkOffPage = selection && orderVersion && orderVersion !== selection.orderVersion &&
    summary.files.length < summary.totalFiles && !summary.files.some(item => item.path === selection.item.path);
  useEffect(() => {
    if (!checkOffPage || !selection || !orderVersion) return;
    const abort = new AbortController();
    void findChangedPath(runId, { scopedExecutionIds, summary, orderVersion }, selection.item.path, abort.signal)
      .then(item => { if (!abort.signal.aborted) setChecked({ selection, orderVersion, item }); })
      .catch(() => { /* A failed lookup cannot confirm an old row. */ });
    return () => abort.abort();
  }, [checkOffPage, runId, scopedExecutionIds, selection, orderVersion, summary]);
  const verified = checked?.selection === selection && checked?.orderVersion === orderVersion ? checked?.item : undefined;
  const offPageItem = checkOffPage ? verified : selection?.item;
  const onOpenFile = useCallback((item: FileChangeItem) => openFile({ runId, path: item.path,
    ...(scopedExecutionIds ? { executionIds: scopedExecutionIds } : {}), ...(item.nodes?.length ? { nodes: item.nodes } : {}),
  }), [runId, scopedExecutionIds, openFile]);
  return { ...changes, reveal: selection, offPageItem, id: useId(), runId, viewScopeKey: node ? `${runId}:${node}` : runId, scopedExecutionIds, onOpenFile, onLoadMore: loadMore };
}
