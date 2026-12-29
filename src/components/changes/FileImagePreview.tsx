import { useEffect, useRef, useState } from "react";
import { throwIfAborted } from "../../services/requestTimeout";
import { Loader2 } from "lucide-react";
import { t } from "../../i18n";
import { registerImageBlobUrl, unregisterImageBlobUrl } from "../../services/originalImagePreview";
import { decodeImageUrl, loadImage } from "../WorkspaceImages";
import { LazyImagePreviewModal } from "../modals/lazyDialogs";

interface FileImagePreviewProps {
  path: string;
  name?: string;
  /** Changes whenever the previewed bytes may have changed. */
  reloadKey?: string;
  load: (signal: AbortSignal) => Promise<Blob>;
  runId?: string;
}

function releaseBlobUrl(url: string | undefined) {
  if (!url) return;
  unregisterImageBlobUrl(url);
  URL.revokeObjectURL(url);
}

/** Inline thumbnail for a changed image file; clicking opens the full-size
 * ImagePreviewModal. Blob URLs stay local to this mounted preview. */
export function FileImagePreview({ path, name, reloadKey, load, runId }: FileImagePreviewProps) {
  const label = name || path.split(/[\\/]/).pop() || t("图片预览");
  const loadRef = useRef(load);
  loadRef.current = load;
  const [src, setSrc] = useState<string | null>();
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const displayedUrl = useRef<string | undefined>(undefined);

  useEffect(() => {
    setSrc(undefined);
    setFailedSrc(null);
    setOpen(false);
    return () => {
      releaseBlobUrl(displayedUrl.current);
      displayedUrl.current = undefined;
    };
  }, [path]);

  useEffect(() => {
    const abort = new AbortController();
    let created: string | undefined;
    void loadImage(abort.signal, async () => {
      const blob = await loadRef.current(abort.signal);
      throwIfAborted(abort.signal);
      const url = URL.createObjectURL(blob);
      registerImageBlobUrl(url, blob);
      created = url;
      await decodeImageUrl(url, abort.signal);
      return url;
    }).then((value) => {
      if (abort.signal.aborted) return;
      // Ownership moves from this load to the mounted preview. Keep the
      // previous blob visible while a refresh swaps in the new bytes.
      created = undefined;
      const previous = displayedUrl.current;
      displayedUrl.current = value;
      if (previous && previous !== value) releaseBlobUrl(previous);
      setFailedSrc(null);
      setSrc(value);
    }).catch(() => {
      if (abort.signal.aborted) return;
      releaseBlobUrl(created);
      created = undefined;
      releaseBlobUrl(displayedUrl.current);
      displayedUrl.current = undefined;
      setSrc(null);
      setOpen(false);
    });
    return () => {
      abort.abort();
      // Only an unpublished URL belongs to this effect. A published URL stays
      // live across reloads and is released when replaced or unmounted.
      releaseBlobUrl(created);
      created = undefined;
    };
  }, [path, reloadKey]);

  if (src === undefined) {
    return <div className="changed-file-image-preview is-loading" role="status" aria-label={t("正在加载图片…")}>
      <Loader2 size={14} className="spin" aria-hidden="true" />
    </div>;
  }
  if (src === null || src === failedSrc) {
    return <div className="changed-file-image-preview is-error" role="alert">{t("无法加载图片")}</div>;
  }
  return <div className="changed-file-image-preview">
    <button
      type="button"
      className="changed-file-image-preview-btn"
      aria-label={t("图片预览")}
      onClick={() => setOpen(true)}
    >
      <img src={src} alt={label} onError={() => { setFailedSrc(src); setOpen(false); }} />
    </button>
    {open && <LazyImagePreviewModal
      images={[{ src, name: label, alt: label, workspacePath: path, runId }]}
      index={0}
      onClose={() => setOpen(false)}
    />}
  </div>;
}
