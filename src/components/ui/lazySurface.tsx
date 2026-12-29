import { Component, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { t } from "../../i18n";
import { retryModuleUrl } from "../../services/moduleRetry";

// Share successful loads, not rejections. Commit as soon as the import
// resolves: a new Suspense fallback can delay nested dialogs by 300ms.
export function lazySurface<P extends object>(
  name: string,
  load: () => Promise<{ default: ComponentType<P> }>,
  failure: (props: P, retry: () => void) => ReactNode,
  loading?: (props: P) => ReactNode,
) {
  let attempt = 0;
  return loadableSurface<P>(async () => {
    const url = retryModuleUrl(name, attempt++);
    if (!url) return load();
    const module = await import(/* @vite-ignore */ url);
    return { default: module.default ?? module[name] };
  }, failure, loading);
}

// A composite surface can retry each of its imports independently. Share
// the resolved view, not a particular module URL, across mounted instances.
export function loadableSurface<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
  failure: (props: P, retry: () => void) => ReactNode,
  loading?: (props: P) => ReactNode,
) {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  function request() {
    return pending ??= load().then(({ default: view }) => {
      loaded = view;
      return view;
    }, error => {
      pending = undefined;
      throw error;
    });
  }

  return class SurfaceBoundary extends Component<P> {
    state = { failed: false, View: loaded };
    static getDerivedStateFromError() { return { failed: true }; }
    componentDidCatch(error: Error) { console.error("Could not render optional view", error); }
    componentDidMount() { if (!this.state.View) this.open(); }
    open = () => {
      if (this.state.failed) this.setState({ failed: false });
      void request().then(View => this.setState({ View }), error => {
        console.error("Could not open optional view", error);
        this.setState({ failed: true });
      });
    };
    render() {
      const { failed, View } = this.state;
      if (failed) return failure(this.props, this.open);
      return View ? <View {...this.props} /> : loading?.(this.props) ?? null;
    }
  };
}

// Own Escape and pointer input even while the parent dialog is inert and
// the download is still pending. A late import cannot reopen a closed dialog.
function DialogStatus({ close, retry }: { close: () => void; retry?: () => void }) {
  const ref = useDialogFocus<HTMLDivElement>({ open: true, onClose: close, handoff: true });
  const message = retry ? t("无法加载弹窗，请重试。") : t("正在加载…");
  return createPortal(
    <div className={`modal-backdrop confirm-backdrop${retry ? "" : " is-loading-dialog"}`}>
      <div ref={ref} role={retry ? "alertdialog" : "dialog"} aria-modal="true" aria-label={message} className="confirm-dialog" tabIndex={-1}>
        <p>{message}</p>
        <div className="confirm-actions">
          <button type="button" className="cancel-btn" onClick={close}>{t("关闭弹窗")}</button>
          {retry && <button type="button" className="primary-btn" onClick={retry}>{t("重试")}</button>}
        </div>
      </div>
    </div>, document.body,
  );
}

// Keep the focus handoff and Escape cancellation without mounting a card.
function SilentDialog({ close }: { close: () => void }) {
  const ref = useDialogFocus<HTMLDivElement>({ open: true, onClose: close, handoff: true });
  return createPortal(
    <div ref={ref} role="dialog" aria-modal="true" aria-busy="true" aria-label={t("正在加载…")}
      className="modal-backdrop confirm-backdrop" tabIndex={-1} onClick={close}
      style={{ opacity: 0, cursor: "progress" }} />,
    document.body,
  );
}

export function lazyDialog<P extends { onClose: () => void }>(
  name: string,
  load: () => Promise<{ default: ComponentType<P> }>,
  { cancel = props => props.onClose(), loadingCard = true }: { cancel?: (props: P) => void; loadingCard?: boolean } = {},
) {
  const status = (props: P, retry?: () => void) => {
    if (typeof document === "undefined") return null;
    const close = () => cancel(props);
    if (!retry && !loadingCard) return <SilentDialog close={close} />;
    return <DialogStatus retry={retry} close={close} />;
  };
  return lazySurface(name, load, status, status);
}
