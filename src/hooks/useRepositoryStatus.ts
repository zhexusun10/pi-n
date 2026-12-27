import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import { RequestTimeoutError } from "../services/requestTimeout";
import { repositoryApi } from "../services/backend/repositories";
import { shareJson } from "../services/structuralSharing";

type Binding = Omit<Awaited<ReturnType<typeof repositoryApi.repositoryStatus>>, "branchStatus"> |
  { repository: string; valid: false; error: string; missing?: never; directOnly?: never };

async function requireRepository(repository: string) {
  const status = await repositoryApi.repositoryStatus(repository);
  if (!status.valid) throw new Error(status.error || t("项目绑定已失效，请重新选择目录。"));
}

// The sidebar's local Git poll already validates the selected binding. Publish
// that part independently so a branch change does not re-render the whole App.
// Explicit checks before a write still bypass this display-only projection.
export function useRepositoryStatus(repository: string) {
  const [binding, setBinding] = useState<Binding>();
  const latest = useRef(0);
  useEffect(() => {
    setBinding(undefined);
    return () => { latest.current++; };
  }, [repository]);

  const readLocalStatus = useCallback(async (path: string, signal: AbortSignal, includeBranch = true) => {
    const ticket = ++latest.current;
    const current = () => !signal.aborted && ticket === latest.current;
    const read = async (withBranch: boolean) => {
      const { branchStatus, ...status } = await repositoryApi.repositoryStatus(path, signal, withBranch);
      if (current()) setBinding(previous => shareJson(previous, status));
      return branchStatus ?? null;
    };
    const fail = (error: unknown) => {
      if (current()) setBinding(previous => shareJson(previous, {
        repository: path, valid: false, error: t("无法确认项目绑定：{0}", String(error)),
      }));
    };
    try {
      return await read(includeBranch);
    } catch (error) {
      // Slow Git history can exhaust the combined request's timeout. Verify
      // the directory separately and let the sidebar retain its last refs.
      if (current() && includeBranch && error instanceof RequestTimeoutError) await read(false).catch(fail);
      else fail(error);
      throw error;
    }
  }, []);
  const repositoryStatus = binding?.repository === repository ? binding : undefined;
  const repositoryBlocked = !!repository && repositoryStatus?.valid === false;
  return { repositoryStatus, repositoryBlocked, requireRepository, readLocalStatus };
}

export type RepositoryAccess = ReturnType<typeof useRepositoryStatus>;
export type ReadLocalStatus = RepositoryAccess["readLocalStatus"];
