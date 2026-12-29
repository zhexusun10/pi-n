import { useEffect, useMemo, useState } from "react";
import { throwIfAborted } from "../services/requestTimeout";
import { t } from "../i18n";
import { registerImageBlobUrl, unregisterImageBlobUrl } from "../services/originalImagePreview";
import { imageApi } from "../services/backend/images";
import { isSafeInlineImageDataUrl } from "../services/workspaceImages";
import type { TranscriptItem } from "../types";
import { LazyImagePreviewModal } from "./modals/lazyDialogs";
import { decodeImageUrl, loadImage, useWorkspaceFileScope } from "./WorkspaceImages";

type ReadImage = NonNullable<TranscriptItem["readImage"]>;

export function ReadImagePreview({ image, path }: { image: ReadImage; path?: string }) {
  const scope = useWorkspaceFileScope();
  const file = typeof path === "string" ? path : "";
  const key = JSON.stringify([scope?.runId, scope?.executionId, file, image.kind, image.kind === "snapshot" && image.id]);
  return <Preview key={key} image={image} file={file} scope={scope} />;
}

// Mounted only for an open disclosure. Keep blob URLs out of the transcript
// cache and retire them with the owning run, execution or card.
function Preview({ image, file, scope }: {
  image: ReadImage;
  file: string;
  scope: ReturnType<typeof useWorkspaceFileScope>;
}) {
  const [loaded, setLoaded] = useState<string | null>();
  const [failedSrc, setFailedSrc] = useState<string>();
  const [open, setOpen] = useState(false);
  const name = file.split(/[\\/]/).pop() || t("图片预览");
  const snapshot = image.kind === "snapshot" ? image.id : undefined;
  const inline = useMemo(() => {
    if (image.kind !== "inline") return;
    const url = `data:${image.mimeType};base64,${image.data}`;
    return isSafeInlineImageDataUrl(url) ? url : null;
  }, [image]);
  const src = inline === undefined ? loaded : inline;

  useEffect(() => {
    if (inline !== undefined || scope?.runId.startsWith("pending-")) return;
    if (!scope?.runId || !snapshot) {
      setLoaded(null);
      return;
    }
    const abort = new AbortController();
    const { signal } = abort;
    let url: string | undefined;
    void loadImage(signal, async () => {
      const blob = await imageApi.getReadImage(scope.runId, snapshot, signal);
      throwIfAborted(signal);
      url = registerImageBlobUrl(URL.createObjectURL(blob), blob);
      await decodeImageUrl(url, signal);
      return url;
    }).then(value => {
      if (!signal.aborted) setLoaded(value);
    }).catch(() => {
      if (!signal.aborted) setLoaded(null);
    });
    return () => {
      abort.abort();
      if (url) {
        unregisterImageBlobUrl(url);
        URL.revokeObjectURL(url);
      }
    };
  }, [inline, scope, snapshot]);

  return <div className="read-image-preview">
    {src === null || (src && src === failedSrc) ? <span role="status">{t("无法加载图片")} · {file || name}</span>
      : !src ? <span role="status">{t("正在加载图片…")}</span>
      : <>
        <button type="button" aria-label={t("图片预览")} onClick={() => setOpen(true)}>
          <img src={src} alt={name} onError={() => setFailedSrc(src)} />
        </button>
        {open && <LazyImagePreviewModal images={[{ src, name, alt: name, workspacePath: file }]}
          index={0} onClose={() => setOpen(false)} />}
      </>}
  </div>;
}
