import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { t } from "../../i18n";
import { registerImageBlobUrl, unregisterImageBlobUrl } from "../../services/originalImagePreview";
import { decodeImageUrl, loadImage } from "../WorkspaceImages";
import { ImagePreviewModal } from "../modals/ImagePreviewModal";

interface FileImagePreviewProps {
  path: string;
  name?: string;
  /** Changes whenever the previewed bytes may have changed. */
  reloadKey?: string;
  load: (signal: AbortSignal) => Promise<Blob>;
  runId?: string;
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

  useEffect(() => {
    const abort = new AbortController();
    let url: string | undefined;
    setSrc(undefined);
    setFailedSrc(null);
    setOpen(false);
    void loadImage(abort.signal, async () => {
      const blob = await loadRef.current(abort.signal);
      abort.signal.throwIfAborted();
      url = registerImageBlobUrl(URL.createObjectURL(blob), blob);
      await decodeImageUrl(url, abort.signal);
      return url;
    }).then((value) => {
      if (!abort.signal.aborted) setSrc(value);
    }).catch(() => {
      if (!abort.signal.aborted) setSrc(null);
    });
    return () => {
      abort.abort();
      if (url) {
        unregisterImageBlobUrl(url);
        URL.revokeObjectURL(url);
      }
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
      <img src={src} alt={label} onError={() => setFailedSrc(src)} />
    </button>
    {open && <ImagePreviewModal
      images={[{ src, name: label, alt: label, workspacePath: path, runId }]}
      index={0}
      onClose={() => setOpen(false)}
    />}
  </div>;
}
