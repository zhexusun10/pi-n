import type { ComponentType } from "react";
import { Terminal } from "@xterm/xterm";
import css from "@xterm/xterm/css/xterm.css?inline";

// Keep the stylesheet in the retryable renderer chunk. A separate failed
// stylesheet preload stays cached by Vite. React deduplicates both uses by href.
export function withXterm<P extends object>(Adapter: ComponentType<P & { Terminal: typeof Terminal }>) {
  return function Xterm(props: P) {
    return <>
      <style href="pi-n-xterm" precedence="terminal">{css}</style>
      <Adapter {...props} Terminal={Terminal} />
    </>;
  };
}
