import { useEffect, useState } from "react";
import { loadWorkbench, preloadWorkbench } from "./workbenchLoader";

type WorkbenchComponent = typeof import("../components/views/AppGraphWorkbench").AppGraphWorkbench;
type NavigationNotice = "idle" | "waiting" | "visible";
const WORKBENCH_LOAD_NOTICE_DELAY_MS = 500;

export function useWorkbenchLoading(isLandingView: boolean, navigationPending: boolean) {
  const [Workbench, setWorkbench] = useState<WorkbenchComponent | null>(null);
  const [workbenchLoadFailed, setWorkbenchLoadFailed] = useState(false);
  const [navigationNotice, setNavigationNotice] = useState<NavigationNotice>("idle");
  useEffect(() => {
    if (isLandingView || Workbench) return;
    let active = true;
    // A new conversation loads quietly behind its retained composer; the
    // navigation handler marks existing conversations before starting a read.
    setWorkbenchLoadFailed(false);
    void loadWorkbench().then(module => {
      if (active) setWorkbench(() => module.AppGraphWorkbench);
    }).catch(error => {
      if (active) {
        console.error("Could not load conversation view", error);
        setWorkbenchLoadFailed(true);
      }
    });
    return () => { active = false; };
  }, [isLandingView, Workbench]);
  // Keep the existing, opaque composer on screen until the destination is
  // ready; switching to an empty Suspense fallback would break its handoff.
  // This retained landing input is only a disabled placeholder, not a Stop
  // control for the running conversation whose workbench is still loading.
  const waitingForWorkbench = !isLandingView && !Workbench;
  const waitingForConversation = navigationPending || waitingForWorkbench;
  const showLandingView = isLandingView || waitingForWorkbench;
  // Only an active history navigation owns the notice. Losing the read
  // (including failure or cancellation on Home) ends it even if the module
  // download continues and is reused by a subsequent send.
  useEffect(() => {
    if (!waitingForConversation) {
      setNavigationNotice("idle");
      setWorkbenchLoadFailed(false);
      return;
    }
    if (navigationNotice !== "waiting") return;
    const timer = setTimeout(() => setNavigationNotice("visible"), WORKBENCH_LOAD_NOTICE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [waitingForConversation, navigationNotice]);

  const showWorkbenchLoadStatus = workbenchLoadFailed || navigationNotice === "visible";
  const beginNavigation = () => {
    setNavigationNotice(current => current === "idle" ? "waiting" : current);
    setWorkbenchLoadFailed(false);
    preloadWorkbench();
  };
  return { Workbench, workbenchLoadFailed, beginNavigation, waitingForConversation, showLandingView, showWorkbenchLoadStatus };
}
