import React, { useEffect, useRef, useState } from "react";
import { t } from "../../i18n";
import { readBackgroundMedia, type BackgroundDraft } from "../../services/backgroundMedia";
import { backgroundSandbox, buildCustomCodeBackgroundDocument } from "../../services/customBackground";
import { isTauriDesktop, isWindowsPlatform } from "../../services/desktopPlatform";
import { GlslShaderCanvas } from "./GlslShaderCanvas";
import { trackBackgroundPointer } from "./backgroundPointer";

type Props = {
  background: BackgroundDraft;
  active: boolean;
  preview?: boolean;
  onError?: (error: string | null) => void;
};

function BackgroundMedia({ background, active, preview, onError }: Props & {
  background: Extract<BackgroundDraft, { kind: "image" | "video" }>;
}) {
  const [loaded, setLoaded] = useState<{ background: BackgroundDraft; url: string }>();
  const [failed, setFailed] = useState<BackgroundDraft>();
  const src = "dataUrl" in background ? background.dataUrl : loaded?.background === background ? loaded.url : "";
  const fail = React.useCallback(() => {
    setFailed(background);
    onError?.(t("无法读取该背景文件，请重试。"));
  }, [background, onError]);
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if ("dataUrl" in background) return;
    let disposed = false;
    let url: string | undefined;
    const media = "blob" in background ? Promise.resolve(background.blob) : readBackgroundMedia(background.mediaId);
    void media.then(blob => {
      if (!disposed) {
        url = URL.createObjectURL(blob);
        setLoaded({ background, url });
      }
    }, () => {
      if (!disposed) fail();
    });
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [background, fail]);

  useEffect(() => {
    const player = video.current;
    if (!player) return;
    if (active) void player.play().catch(() => {});
    else player.pause();
    return () => player.pause();
  }, [active, src]);

  if (failed === background) return preview ? null : <div className="landing-page-grid" />;
  if (!src) return null;
  const className = preview ? "settings-background-preview-image" : "landing-page-custom-image";
  return background.kind === "video"
    ? <video ref={video} className={className} src={src} muted loop playsInline disablePictureInPicture tabIndex={-1} onError={fail} />
    : active ? <img className={className} src={src} alt="" draggable={false} onError={fail} /> : null;
}

function BackgroundFrame({ background, preview }: Props & {
  background: Extract<BackgroundDraft, { kind: "web" | "code" }>;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const initialized = useRef(false);
  const web = background.kind === "web";
  const sandbox = web ? "allow-scripts" : backgroundSandbox(background.language);
  const html = React.useMemo(() => background.kind === "code" ? buildCustomCodeBackgroundDocument(background) : undefined, [background]);
  const desktop = !!sandbox && isTauriDesktop();
  const shell = isWindowsPlatform() ? "http://pin-bg.localhost" : "pin-bg://localhost";
  const src = desktop ? shell + (web ? "/web" : "/code") : web ? background.url : undefined;

  useEffect(() => {
    if (!frame.current || preview || web || !sandbox) return;
    return trackBackgroundPointer(frame.current, (x, y) => {
      frame.current?.contentWindow?.postMessage({ type: "background-pointer", x, y }, "*");
    });
  }, [preview, web, sandbox]);

  return (
    <iframe
      ref={frame}
      title=""
      className={preview ? "settings-background-preview-iframe" : "landing-page-custom-code"}
      sandbox={sandbox}
      referrerPolicy="no-referrer"
      allow="autoplay 'none'; camera 'none'; microphone 'none'; geolocation 'none'"
      tabIndex={-1}
      src={src}
      srcDoc={desktop ? undefined : html}
      onLoad={desktop ? event => {
        if (initialized.current) return;
        initialized.current = true;
        event.currentTarget.contentWindow?.postMessage(web ? { url: background.url } : { html }, "*");
      } : undefined}
    />
  );
}

// Settings and Home must use identical sandbox, decode and playback rules.
export function CustomBackground({ background, active, preview, onError }: Props) {
  const [visible, setVisible] = useState(() => typeof document !== "undefined" && !document.hidden);
  useEffect(() => {
    const sync = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  const running = active && visible;
  if (background.kind === "code" && background.language === "glsl") {
    return <GlslShaderCanvas className={preview ? "settings-background-preview-canvas" : "landing-page-custom-code"}
      code={background.code} active={running} onError={onError} />;
  }
  if (background.kind === "web" || background.kind === "code") {
    // Remount the sandbox on edits; never send source to an existing, possibly navigated frame.
    return running ? <BackgroundFrame key={background.kind === "web" ? background.url : background.code}
      background={background} active={running} preview={preview} /> : null;
  }
  return <BackgroundMedia background={background} active={running} preview={preview} onError={onError} />;
}
