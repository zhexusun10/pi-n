import { Component, lazy, Suspense } from "react";
import { retryableImport } from "../../services/moduleRetry";
import { loadXterm } from "./loadXterm";
import type { XtermSurfaceProps } from "./XtermSurface";

const loadSurface = retryableImport("XtermSurface", () => import("./XtermSurface"));
type Props = XtermSurfaceProps & { onFailure: () => void };

/** Each PTY instance gets its own error boundary and a fresh import on restart. */
export class TerminalSurfaceBoundary extends Component<Props> {
  state = { failed: false };
  private readonly Surface = lazy(async () => {
    const [{ default: Surface }, { Terminal }] = await Promise.all([loadSurface(), loadXterm()]);
    return { default: (props: XtermSurfaceProps) => <Surface {...props} Terminal={Terminal} /> };
  });

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidCatch(error: Error) {
    console.error("Could not open terminal surface", error);
    this.props.onFailure();
  }

  render() {
    if (this.state.failed) return null;
    const { onFailure, ...props } = this.props;
    return (
      <Suspense fallback={null}>
        <this.Surface {...props} />
      </Suspense>
    );
  }
}
