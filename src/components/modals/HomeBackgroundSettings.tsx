import React, { useEffect, useRef, useState } from "react";
import { Code2, Globe, Plus, Upload, X } from "lucide-react";
import { t } from "../../i18n";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { BackgroundDraft } from "../../services/backgroundMedia";
import {
  BACKGROUND_FILE_ACCEPT, CustomBackgroundError, detectCustomCodeLanguage,
  MAX_BACKGROUND_MEDIA_BYTES, MAX_CUSTOM_CODE_BYTES, parseCustomBackgroundFile,
} from "../../services/customBackground";
import { readDesktopDrop, subscribeDesktopDrop } from "../../services/desktopDrop";
import { backgroundWebUrl, type LandingBackground, useDarkMode } from "../../services/displayPreferences";
import { CustomBackground } from "../ui/CustomBackground";
import { PixelField } from "../ui/PixelField";

interface Props {
  selected: LandingBackground;
  setSelected: (next: LandingBackground) => void;
  custom: BackgroundDraft | null;
  setCustom: React.Dispatch<React.SetStateAction<BackgroundDraft | null>>;
  setLoading: (loading: boolean) => void;
  inputError: string | null;
  setInputError: (error: string | null) => void;
  saving: boolean;
}

export function HomeBackgroundSettings({
  selected, setSelected, custom, setCustom, setLoading, inputError, setInputError, saving,
}: Props) {
  const dark = useDarkMode();
  const input = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const tooLarge = t("媒体文件不能超过 100 MiB，代码不能超过 512 KiB。");

  const resetInput = () => {
    request.current++;
    setLoading(false);
    setError(null);
    setInputError(null);
  };

  const update = (value: BackgroundDraft | null) => {
    resetInput();
    setCustom(previous => value && previous?.hideHomeText ? { ...value, hideHomeText: true } : value);
    if (value) setSelected("custom");
    else if (selected === "custom") setSelected("grid");
  };

  const load = async (source: File | string) => {
    if (saving) return;
    const id = ++request.current;
    setError(null);
    setLoading(true);
    try {
      const file = typeof source === "string" ? await readDesktopDrop(source, MAX_BACKGROUND_MEDIA_BYTES) : source;
      if (!(file instanceof File)) throw new CustomBackgroundError("unsupported");
      const parsed = await parseCustomBackgroundFile(file);
      if (request.current !== id) return;
      setEditing(false);
      update(parsed);
    } catch (cause) {
      if (request.current !== id) return;
      setLoading(false);
      const code = cause instanceof CustomBackgroundError ? cause.code : cause;
      if (code === "too-large") setError(tooLarge);
      else if (code === "empty") setError(t("上传的代码文件为空。"));
      else if (code === "unsupported") setError(t("请选择图片、视频、HTML、CSS、SVG、JS、GLSL 或 HTTPS 网页快捷方式。"));
      else setError(t("无法读取该背景文件，请重试。"));
    }
  };

  const onDesktopDrop = useStableCallback((target: Element | null, paths?: string[]) => {
    const over = !saving && !!target?.closest("[data-background-drop]");
    setDragging(over && !paths);
    if (over && paths?.length) void load(paths[0]);
  });
  useEffect(() => {
    const unsubscribe = subscribeDesktopDrop(onDesktopDrop);
    return () => { request.current++; unsubscribe(); };
  }, [onDesktopDrop]);

  const applyText = (value: string) => {
    setText(value);
    if (!value.trim()) {
      if (custom?.kind === "code" || custom?.kind === "web") update(null);
      else resetInput();
      return;
    }
    // Never save the last valid URL while the editor shows a different one.
    const rejectInput = (message: string) => {
      resetInput();
      setEditing(true);
      setInputError(message);
    };
    if (new Blob([value]).size > MAX_CUSTOM_CODE_BYTES) {
      rejectInput(tooLarge);
      return;
    }
    const trimmed = value.trim();
    const url = /^https:\/\//i.test(trimmed) ? backgroundWebUrl(trimmed) : null;
    if (url) {
      update({ kind: "web", name: new URL(url).hostname, url });
      return;
    }
    if (/^[a-z][\w+.-]*:\/\//i.test(trimmed)) {
      rejectInput(t("请输入有效的 HTTPS 网址。"));
      return;
    }
    const language = detectCustomCodeLanguage(value);
    const name = custom?.kind === "code" && custom.language === language ? custom.name : "background." + language;
    update({ kind: "code", name, language, code: value });
  };

  const dropProps: React.HTMLAttributes<HTMLElement> = {
    onDragOver: event => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!saving) setDragging(true);
    },
    onDragLeave: event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop: event => {
      event.preventDefault();
      setDragging(false);
      const file = event.dataTransfer.files[0];
      if (file) void load(file);
    },
    onPaste: event => {
      if (saving) return;
      event.preventDefault();
      const file = event.clipboardData.files[0];
      if (file) void load(file);
      else {
        const value = event.clipboardData.getData("text/plain");
        if (value.trim()) applyText(value);
      }
    },
  };
  const dragClass = dragging ? " is-drag-over" : "";
  return (
    <>
      <h5 className="settings-ui-group-title">{t("首页背景")}</h5>
      <p className="section-desc settings-background-description">
        {t("支持图片、视频、网页快捷方式和代码。")}
        <button type="button" className="settings-background-code-toggle" disabled={saving}
          aria-expanded={editing} onClick={() => {
            setText(custom?.kind === "code" ? custom.code : custom?.kind === "web" ? custom.url : "");
            setInputError(null);
            setEditing(!editing);
          }}>
          {editing ? <X size={13} /> : <Code2 size={13} />}
          {editing ? t("收起") : custom?.kind === "code" || custom?.kind === "web" ? t("编辑代码或网址") : t("粘贴代码或网址")}
        </button>
      </p>
      <fieldset className="settings-background-options" disabled={saving}>
        <legend className="sr-only">{t("首页背景")}</legend>
        <label className={`settings-background-option ${selected === "grid" ? "is-selected" : ""}`}>
          <span className="settings-background-preview settings-background-preview-grid" aria-hidden="true" />
          <span className="settings-background-option-label">
            <input type="radio" name="landing-background" value="grid" checked={selected === "grid"}
              onChange={() => setSelected("grid")} />
            <span>
              <strong>{dark ? t("浅灰格子") : t("三色格子")}</strong>
              <small>{dark ? t("深灰背景上的浅灰细线") : t("图标三色细线格子背景")}</small>
            </span>
          </span>
        </label>
        <label className={`settings-background-option ${selected === "pixels" ? "is-selected" : ""}`}>
          <span className="settings-background-preview settings-background-preview-pixels" aria-hidden="true">
            <PixelField preview />
          </span>
          <span className="settings-background-option-label">
            <input type="radio" name="landing-background" value="pixels" checked={selected === "pixels"}
              onChange={() => setSelected("pixels")} />
            <span><strong>{t("像素点阵")}</strong><small>{t("渐隐的三色像素")}</small></span>
          </span>
        </label>
        {custom ? (
          <div data-background-drop {...dropProps}
            className={`settings-background-option settings-background-option-custom${selected === "custom" ? " is-selected" : ""}${dragClass}`}>
            <label className="settings-background-option-hit">
              <span className="settings-background-preview settings-background-preview-custom" aria-hidden="true">
                {/* Never contact a site while typing a URL or opening Settings. */}
                {custom.kind === "web" ? (
                  <span className="settings-background-web"><Globe size={18} />{new URL(custom.url).hostname}</span>
                ) : (
                  <CustomBackground background={custom} preview active onError={setError} />
                )}
              </span>
              <span className="settings-background-option-label">
                <input type="radio" name="landing-background" value="custom" checked={selected === "custom"}
                  onChange={() => setSelected("custom")} />
                <span className="settings-background-option-text">
                  <strong>{t("自定义")}</strong>
                  <small title={custom.name}>{custom.name}</small>
                </span>
              </span>
            </label>
            <div className="settings-background-custom-actions">
              <button type="button" className="settings-background-custom-action" aria-label={t("替换背景文件")}
                title={t("替换背景文件")} onClick={() => input.current?.click()}>
                <Upload size={12} />
              </button>
              <button type="button" className="settings-background-custom-action" aria-label={t("移除自定义背景")}
                title={t("移除自定义背景")} onClick={() => { setEditing(false); update(null); }}>
                <X size={12} />
              </button>
            </div>
          </div>
        ) : (
          <button type="button" data-background-drop {...dropProps}
            className={`settings-background-option settings-background-add${dragClass}`}
            aria-label={t("上传自定义背景")} onClick={() => input.current?.click()}>
            <span className="settings-background-add-icon" aria-hidden="true"><Plus size={17} strokeWidth={1.6} /></span>
            <span className="settings-background-add-copy">
              <strong>{t("自定义")}</strong>
              <small>{t("拖入或选择文件")}</small>
            </span>
          </button>
        )}
      </fieldset>
      <input ref={input} type="file" hidden accept={BACKGROUND_FILE_ACCEPT} aria-label={t("选择背景文件")}
        disabled={saving} onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void load(file);
        }} />
      {selected === "custom" && custom && (
        <label className="settings-toggle-row settings-background-text-toggle">
          <span><strong>{t("隐藏首页文字")}</strong></span>
          <input type="checkbox" checked={!!custom.hideHomeText} disabled={saving}
            onChange={event => setCustom({ ...custom, hideHomeText: event.target.checked })} />
        </label>
      )}
      {editing && (
        <textarea className="settings-custom-bg-textarea" rows={5} disabled={saving} spellCheck={false}
          value={text} aria-invalid={!!inputError} aria-label={t("自定义背景代码")} placeholder={t("粘贴 HTML、CSS、SVG、JS、GLSL 或 HTTPS 网址…")}
          onChange={event => applyText(event.target.value)} />
      )}
      {custom?.kind === "web" && selected === "custom" && !inputError && !error && (
        <p className="section-desc">{t("保存后，首页将加载该网页。部分网站不允许嵌入。")}</p>
      )}
      {(inputError || error) && <p role="alert" className="settings-language-error">{inputError || error}</p>}
    </>
  );
}
