import { Component, lazy, Suspense, type ComponentProps } from "react";
import { retryableImport } from "../../services/moduleRetry";
import type { WorkspaceTerminalHost } from "./WorkspaceTerminalHost";

const loadHost = retryableImport("WorkspaceTerminalHost", () => import("./WorkspaceTerminalHost"));

type Props = ComponentProps<typeof WorkspaceTerminalHost> & {
  onFailure: (key: string) => void;
};

/** Isolate a failed dock from the conversation and shells in other workspaces.
 * React.lazy caches rejections, so opening a new dock must get a new loader. */
export class TerminalDockBoundary extends Component<Props> {
  state = { failed: false };
  private readonly Host = lazy(() => loadHost().then(module => ({ default: module.WorkspaceTerminalHost })));

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidCatch(error: Error) {
    console.error("Could not open terminal dock", error);
    this.props.onFailure(this.props.dock.key);
  }

  render() {
    if (this.state.failed) return null;
    const { onFailure, ...props } = this.props;
    return <Suspense fallback={null}><this.Host {...props} /></Suspense>;
  }
}
