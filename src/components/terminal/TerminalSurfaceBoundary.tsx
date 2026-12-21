import { Component, lazy, Suspense, type ComponentProps } from "react";
import { retryableImport } from "../../services/moduleRetry";
import type { XtermSurface } from "./XtermSurface";

const loadSurface = retryableImport("XtermSurface", () => import("./XtermSurface"));

type Props = ComponentProps<typeof XtermSurface> & { onFailure: () => void };

/** Each PTY instance gets its own error boundary and a fresh import on restart. */
export class TerminalSurfaceBoundary extends Component<Props> {
  state = { failed: false };
  private readonly Surface = lazy(loadSurface);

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
