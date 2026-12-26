import { t, localizeError } from "../i18n";
import { openExternalUrl, resolveExternalHttpUrl, copyTextToClipboard } from "../services/externalLink";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence, useIsPresent, useReducedMotion } from "motion/react";
import {
  Key,
  Globe,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  ExternalLink,
  Copy,
  Check,
  Eye,
  EyeOff,
  LogIn,
  Trash2,
  X,
  Search,
  ChevronDown,
} from "lucide-react";
import { CollapsibleCardBody } from "./CollapsibleCardBody";
import { SettingsSelect } from "./ui/SettingsSelect";
import { useDialogFocus } from "../hooks/useDialogFocus";
import {
  providerAuth,
  hasUnsupportedCredentialCharacters,
  type LoginState,
  type ProviderCatalog,
  type ProviderInfo,
} from "../services/providerAuth";

const AUTH_SUCCESS_MS = 2000;
type LoginAnchor = "providers" | "credentials";

// Only the supported-provider list remembers its expansion for this page.
// Bound credentials always start collapsed when Settings is reopened.
let providersExpanded = false;

function safeAuthUrl(url?: string) {
  return url ? resolveExternalHttpUrl(url) : null;
}

function AuthLink({ url, label, copied, onCopy }: { url?: string; label?: string; copied: boolean; onCopy: (text: string) => void }) {
  const safeUrl = url ? resolveExternalHttpUrl(url) : null;
  if (!safeUrl) return null;
  return (
    <div className="provider-auth-link-row">
      <a
        href={safeUrl}
        target="_blank"
        rel="noopener noreferrer"
        referrerPolicy="no-referrer"
        className="provider-oauth-btn"
      >
        <ExternalLink size={14} />
        <span>{label || t("在浏览器中打开授权页面")}</span>
      </a>
      <button
        type="button"
        className="copy-btn provider-oauth-copy-btn"
        onClick={() => onCopy(safeUrl)}
        aria-label={copied ? t("已复制") : t("复制链接")}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
        <span>{copied ? t("已复制") : t("复制链接")}</span>
      </button>
    </div>
  );
}

function LoginPanelReveal({ children }: { children: ReactNode }) {
  const reduceMotion = useReducedMotion();
  const isPresent = useIsPresent();
  return (
    <motion.div
      className="active-login-reveal"
      inert={!isPresent}
      aria-hidden={!isPresent || undefined}
      initial={reduceMotion ? false : { gridTemplateRows: "0fr", opacity: 0, y: -6 }}
      animate={{ gridTemplateRows: "1fr", opacity: 1, y: 0 }}
      exit={{ gridTemplateRows: "0fr", opacity: 0, y: -6 }}
      transition={{ duration: reduceMotion ? 0 : 0.22, ease: [0.25, 1, 0.5, 1] }}
    >
      <div className="active-login-clip">{children}</div>
    </motion.div>
  );
}

export function ProviderSettings({ onCatalogChange, onBusyChange }: {
  onCatalogChange: (catalog: ProviderCatalog | undefined) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const settingsPresent = useIsPresent();
  const [catalog, setCatalog] = useState<ProviderCatalog | undefined>(() => providerAuth.getCachedCatalog() ?? undefined);
  const [activeProvider, setActiveProvider] = useState<ProviderInfo | null>(null);
  const [loginAnchor, setLoginAnchor] = useState<LoginAnchor>("providers");
  const openedAuthUrls = useRef(new Set<string>());
  const [selectedMethod, setSelectedMethod] = useState<"api_key" | "oauth">("api_key");
  const [login, setLogin] = useState<LoginState>();
  const [answer, setAnswer] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(() => !providerAuth.getCachedCatalog());
  const [error, setError] = useState("");
  const [actionSuccess, setActionSuccess] = useState("");
  const [confirmDeleteProvider, setConfirmDeleteProvider] = useState<ProviderInfo | null>(null);
  const successNotice = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [showProviders, setShowProviders] = useState(() => providersExpanded);
  const [showConfigured, setShowConfigured] = useState(false);

  const mounted = useRef(false);
  const activeId = useRef<string | undefined>(undefined);
  const authGeneration = useRef(0);
  const loginRevision = useRef(0);
  const catalogGeneration = useRef(0);
  const actionInFlight = useRef(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const successTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const credentialInputError = login?.prompt?.type === "secret" && hasUnsupportedCredentialCharacters(answer)
    ? t("API Key 只能包含 ASCII 可见字符，不能包含中文、全角符号或换行。")
    : "";

  useEffect(() => providerAuth.subscribeCatalog(() => {
    const next = providerAuth.getCachedCatalog();
    // poll/respond invalidate the cache before returning success. Keep the
    // current rows mounted while the refreshed catalog is on its way.
    if (next || !activeId.current) setCatalog(next ?? undefined);
  }), []);

  async function load(refresh = false) {
    const generation = ++catalogGeneration.current;
    if (refresh || !catalog) {
      onBusyChange(true);
      setBusy(true);
    }
    setError("");
    try {
      const result = await providerAuth.catalog(refresh);
      if (mounted.current && generation === catalogGeneration.current) {
        setCatalog(result);
        setActiveProvider(current => current ? result.providers.find(p => p.id === current.id) ?? current : null);
      }
    } catch (err) {
      if (mounted.current && generation === catalogGeneration.current) setError(String(err));
    } finally {
      if (mounted.current && generation === catalogGeneration.current && !actionInFlight.current) setBusy(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      authGeneration.current += 1;
      catalogGeneration.current += 1;
      if (copyTimer.current) clearTimeout(copyTimer.current);
      if (successTimer.current) clearTimeout(successTimer.current);
      if (activeId.current) void providerAuth.cancel(activeId.current).catch(() => {});
    };
  }, []);

  useEffect(() => {
    setAnswer("");
  }, [login?.prompt?.id]);

  function setProvidersExpanded(expanded: boolean) {
    providersExpanded = expanded;
    setShowProviders(expanded);
  }

  useEffect(() => {
    if (!settingsPresent || selectedMethod !== "oauth" || login?.status !== "pending") return;
    for (const event of login.events) {
      const url = safeAuthUrl(event.type === "auth_url" ? event.url : event.type === "device_code" ? event.verificationUri : undefined);
      if (!url || openedAuthUrls.current.has(url)) continue;
      openedAuthUrls.current.add(url);
      // Try once per URL, never on every poll. The visible AuthLink remains
      // available when browser popup policy blocks the automatic opening.
      void openExternalUrl(url);
    }
  }, [login, selectedMethod, settingsPresent]);

  // User navigation dismisses the confirmation and disarms its timer without
  // cancelling a completed login or disturbing a pending one.
  function dismissSuccess() {
    if (login?.status !== "complete") return;
    setLogin(undefined);
    setActiveProvider(null);
  }

  useEffect(() => {
    if (!settingsPresent || login?.status !== "complete") return;
    activeId.current = undefined;
    void load(true);
    const generation = authGeneration.current;
    const timer = setTimeout(() => {
      if (generation !== authGeneration.current) return;
      // Collapsing a long catalog must not strand someone looking at the
      // confirmation several settings sections below Provider.
      const notice = successNotice.current;
      const pane = notice?.closest<HTMLElement>(".settings-sections");
      if (notice && pane?.scrollTop) {
        const { top, bottom } = notice.getBoundingClientRect();
        const viewport = pane.getBoundingClientRect();
        if (top < viewport.bottom && bottom > viewport.top) pane.scrollTop = 0;
      }
      dismissSuccess();
      setShowConfigured(false);
      setProvidersExpanded(false);
      setSearchQuery("");
    }, AUTH_SUCCESS_MS);
    return () => clearTimeout(timer);
  }, [login?.id, login?.status, settingsPresent]);

  useEffect(() => {
    if (!settingsPresent || !login || login.status !== "pending") return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;

    const generation = authGeneration.current;
    const poll = async () => {
      if (actionInFlight.current) { timer = setTimeout(poll, 700); return; }
      const revision = loginRevision.current;
      try {
        const next = await providerAuth.poll(login.id);
        if (stopped || generation !== authGeneration.current) return;
        if (revision !== loginRevision.current) { timer = setTimeout(poll, 700); return; }
        setLogin(next);
        if (next.status !== "pending") {
          activeId.current = undefined;
        } else {
          timer = setTimeout(poll, 700);
        }
      } catch (err) {
        if (stopped || generation !== authGeneration.current) return;
        if (revision !== loginRevision.current) { timer = setTimeout(poll, 700); return; }
        setError(String(err));
        activeId.current = undefined;
        setLogin(undefined);
      }
    };

    timer = setTimeout(poll, 300);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [login?.id, login?.status, settingsPresent]);

  async function startLogin(p: ProviderInfo, method: "api_key" | "oauth", anchor = loginAnchor) {
    if (actionInFlight.current) return;
    const generation = ++authGeneration.current;
    loginRevision.current += 1;
    actionInFlight.current = true;
    if (activeId.current) void providerAuth.cancel(activeId.current).catch(() => {});
    activeId.current = undefined;
    setAnswer("");
    setShowKey(false);
    setCopiedKey(null);
    onBusyChange(true);
    setBusy(true);
    setError("");
    setLogin(undefined);
    openedAuthUrls.current.clear();
    setActiveProvider(p);
    setLoginAnchor(anchor);
    setSelectedMethod(method);

    try {
      const next = await providerAuth.login(p.id, method);
      if (!mounted.current || generation !== authGeneration.current) {
        await providerAuth.cancel(next.id);
        return;
      }
      activeId.current = next.id;
      setLogin(next);
    } catch (err) {
      if (mounted.current && generation === authGeneration.current) setError(String(err));
    } finally {
      if (generation === authGeneration.current) {
        actionInFlight.current = false;
        if (mounted.current) setBusy(false);
      }
    }
  }

  async function respond() {
    if (!login?.prompt || !answer.trim() || actionInFlight.current) return;
    // API keys travel in HTTP headers. Never send text that could only fail
    // later inside the provider client, after Pi has stored the credential.
    if (login.prompt.type === "secret" && hasUnsupportedCredentialCharacters(answer)) return;
    const generation = authGeneration.current;
    const revision = ++loginRevision.current;
    actionInFlight.current = true;
    const value = answer;
    setAnswer("");
    onBusyChange(true);
    setBusy(true);
    setError("");
    try {
      const next = await providerAuth.respond(login.id, login.prompt.id, value);
      if (mounted.current && generation === authGeneration.current && revision === loginRevision.current) setLogin(next);
    } catch (err) {
      if (mounted.current && generation === authGeneration.current) {
        setAnswer(value);
        setError(String(err));
      }
    } finally {
      if (generation === authGeneration.current) {
        actionInFlight.current = false;
        if (mounted.current) setBusy(false);
      }
    }
  }

  const deleteDialogRef = useDialogFocus<HTMLDivElement>({
    open: confirmDeleteProvider !== null,
    onClose: () => setConfirmDeleteProvider(null),
    initialFocus: ".confirm-cancel-btn",
  });

  async function logout(p: ProviderInfo) {
    onBusyChange(true);
    setBusy(true);
    setError("");
    setActionSuccess("");
    try {
      await providerAuth.logout(p.id);
      if (!mounted.current) return;
      // Credentials are shared across roles. Retain selections so re-login
      // does not silently change any role's saved model configuration.
      setCatalog((prev) => {
        if (!prev) return prev;
        const updated = {
          ...prev,
          providers: prev.providers.map((prov) =>
            prov.id === p.id
              ? { ...prov, configured: false, authSource: null, authEnvVar: null }
              : prov
          ),
          models: prev.models.map((m) =>
            m.provider === p.id ? { ...m, available: false } : m
          ),
        };
        providerAuth.setCachedCatalog(updated);
        return updated;
      });
      await load();
      if (!mounted.current) return;
      setActiveProvider(current => current?.id === p.id ? null : current);
      if (activeProvider?.id === p.id) setLogin(undefined);
      setActionSuccess(
        p.authSource === "env"
          ? t("已在 Pi^n 中屏蔽 {0} ({1}) 的环境变量凭据。", p.name, p.id)
          : t("已成功删除 {0} ({1}) 的 API Key 凭据。", p.name, p.id)
      );
      if (successTimer.current) clearTimeout(successTimer.current);
      successTimer.current = setTimeout(() => {
        successTimer.current = null;
        if (mounted.current) setActionSuccess("");
      }, 4500);
    } catch (err) {
      if (mounted.current) setError(String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function handleCancelLogin() {
    authGeneration.current += 1;
    loginRevision.current += 1;
    const id = activeId.current || login?.id;
    if (id) void providerAuth.cancel(id).catch(() => {});
    activeId.current = undefined;
    actionInFlight.current = false;
    setBusy(false);
    setLogin(undefined);
    setActiveProvider(null);
    setAnswer("");
    setShowKey(false);
    setCopiedKey(null);
  }

  async function copyText(text: string, key = text) {
    try {
      if (!await copyTextToClipboard(text)) throw new Error(t("复制失败，请检查剪贴板权限。"));
      if (!mounted.current) return;
      setCopiedKey(key);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => { if (mounted.current) setCopiedKey(null); }, 2000);
    } catch (error) {
      if (mounted.current) setError(String(error));
    }
  }

  const pending = login?.status === "pending";

  // Share the single catalog with the separate role settings section, including
  // immediate credential removal and successful API-key/OAuth authentication.
  useEffect(() => { onCatalogChange(catalog); }, [catalog, onCatalogChange]);
  useEffect(() => { onBusyChange(busy || pending); }, [busy, pending, onBusyChange]);

  const providers = catalog?.providers ?? [];
  const query = searchQuery.trim().toLowerCase();
  const filteredProviders = providers.filter(
    (p) =>
      // Keep the selected card and its interactive flow reachable while searching.
      (loginAnchor === "providers" && p.id === activeProvider?.id) ||
      p.name.toLowerCase().includes(query) ||
      p.id.toLowerCase().includes(query)
  );

  // Prefer the Codex sign-in when both OpenAI entries match a search.
  if (query) {
    const openai = filteredProviders.findIndex(p => p.id === "openai");
    const codex = filteredProviders.findIndex(p => p.id === "openai-codex");
    if (openai >= 0 && codex > openai) {
      const [provider] = filteredProviders.splice(codex, 1);
      filteredProviders.splice(openai, 0, provider);
    }
  }

  const configuredProviders = providers.filter(
    (p) => p.configured && p.authEnvVar !== "configured API key"
  );
  const loginPanelVisible = loginAnchor === "credentials"
    ? showConfigured && configuredProviders.some(p => p.id === activeProvider?.id)
    : showProviders && filteredProviders.some(p => p.id === activeProvider?.id);

  function renderProvider(p: ProviderInfo, anchor: LoginAnchor) {
    const selected = loginAnchor === anchor && activeProvider?.id === p.id;
    const isOAuth = p.authType === "oauth";
    const method = isOAuth
      ? "oauth"
      : p.methods.find(m => m.id === "api_key")?.id ?? p.methods[0]?.id ?? "api_key";
    const updateLabel = isOAuth ? t("重新授权") : t("修改 Key");
    const deleteLabel = isOAuth ? t("解除授权") : t("删除 API Key");
    const identity = (
      <span className="provider-brand-info">
        <span className="provider-name">{p.name}</span>
        <code className="provider-id">{p.id}</code>
      </span>
    );

    return (
      <Fragment key={p.id}>
        <div className={`${anchor === "credentials" ? "configured-row" : "provider-card"}${selected ? " selected" : ""}`}>
          {p.configured ? (
            <>
              {identity}
              <span className="provider-badge" title={t("已配置")}>
                <CheckCircle2 size={13} />
                {isOAuth ? "OAuth" : p.authType === "api_key" ? "API Key" : t("已配置")}
              </span>
              <div className="provider-card-actions">
                <button
                  type="button"
                  className="card-action-btn reauth-btn"
                  disabled={busy || pending}
                  aria-label={`${p.name} ${updateLabel}`}
                  title={updateLabel}
                  onClick={() => void startLogin(p, method, anchor)}
                >
                  {isOAuth ? <RefreshCw size={14} /> : <Key size={14} />}
                  {anchor === "credentials" && <span>{updateLabel}</span>}
                </button>
                <button
                  type="button"
                  className="card-action-btn logout-btn"
                  disabled={busy || pending}
                  aria-label={`${p.name} ${deleteLabel}`}
                  title={deleteLabel}
                  onClick={() => { dismissSuccess(); setConfirmDeleteProvider(p); }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </>
          ) : p.methods.length > 0 ? (
            <button
              type="button"
              className="login-btn"
              disabled={busy || pending}
              onClick={() => void startLogin(p, method, anchor)}
            >
              {identity}
              <span className="provider-login-action"><LogIn size={13} aria-hidden="true" />{t("登录")}</span>
            </button>
          ) : (
            <>
              {identity}
              <span className="env-only-hint">{t("由环境变量或系统配置")}</span>
            </>
          )}
        </div>
        <AnimatePresence>{selected && renderLoginPanel()}</AnimatePresence>
      </Fragment>
    );
  }

  function renderLoginPanel() {
    let content: ReactNode;
    if (login?.status === "complete") {
      content = (
        <div ref={successNotice} className="login-status-alert success" role="status">
          <CheckCircle2 size={16} />
          <span>{t("{0} 认证成功，凭据已保存到本机。", activeProvider?.name || login.provider)}</span>
          <button type="button" className="icon-button-close" onClick={dismissSuccess} aria-label={t("关闭提示")}>
            <X size={15} />
          </button>
        </div>
      );
    } else {
      content = (
        <div className="active-login-form">
          <div className="active-login-header">
            <div className="active-login-title">
              <LogIn size={16} />
              <strong>
                {t("登录与认证绑定: ")}{activeProvider?.name || login?.provider}
              </strong>
            </div>
            <button
              type="button"
              className="icon-button-close"
              onClick={handleCancelLogin}
              aria-label={t("取消 / 关闭登录面板")}
            >
              <X size={15} />
            </button>
          </div>

          {/* Method Selector tabs if multiple methods available */}
          {activeProvider && activeProvider.methods.length > 1 && (
            <div className="auth-method-tabs">
              {activeProvider.methods.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`auth-method-tab ${selectedMethod === m.id ? "active" : ""}`}
                  aria-pressed={selectedMethod === m.id}
                  disabled={busy}
                  onClick={() => {
                    if (selectedMethod !== m.id) {
                      void startLogin(activeProvider, m.id);
                    }
                  }}
                >
                  {m.id === "oauth" ? <Globe size={14} /> : <Key size={14} />}
                  <span>
                    {m.id === "oauth"
                      ? (activeProvider.id === "openai"
                          ? t("浏览器登录 (ChatGPT)")
                          : t("浏览器登录 (OAuth)"))
                      : t("API Key 登录")}
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* Browser Login Flow (OAuth) */}
          {selectedMethod === "oauth" && (
            <>
              {login?.events && login.events.length > 0 && (
                <div className="login-events-container">
                  {login.events.map((event, i) => (
                    <div key={i} className="login-event-item">
                      {event.message && <p className="event-msg">{event.message}</p>}
                      {event.instructions && (
                        <p className="event-inst">{event.instructions}</p>
                      )}
                      {event.userCode && (
                        <div className="device-code-box">
                          <div className="device-code-label">{t("设备授权码 (Device Code):")}</div>
                          <div className="device-code-value">
                            <code>{event.userCode}</code>
                            <button
                              type="button"
                              className="copy-btn"
                              onClick={() => void copyText(event.userCode!, `code:${i}`)}
                              aria-label={t("复制到剪贴板")}
                            >
                              {copiedKey === `code:${i}` ? <Check size={14} /> : <Copy size={14} />}
                              <span>{copiedKey === `code:${i}` ? t("已复制") : t("复制")}</span>
                            </button>
                          </div>
                        </div>
                      )}
                      <AuthLink
                        url={event.url || event.verificationUri}
                        copied={copiedKey === `url:${i}`}
                        onCopy={(text) => void copyText(text, `url:${i}`)}
                      />
                      {event.links?.map((link, index) => (
                        <AuthLink
                          key={index}
                          url={link.url}
                          label={link.label}
                          copied={copiedKey === `link:${i}:${index}`}
                          onCopy={(text) => void copyText(text, `link:${i}:${index}`)}
                        />
                      ))}
                    </div>
                  ))}
                </div>
              )}

              {/* Pending Pulse Waiter */}
              {pending && (!login?.prompt || login.prompt.type === "manual_code") && (
                <div className="pending-poll-indicator">
                  <div className="pulse-dot"></div>
                  <span>{t("正在等待 Pi 内核完成授权校验，请在浏览器中确认...")}</span>
                </div>
              )}

              {/* Fallback manual redirect URL input (only if upstream requests manual_code) */}
              {login?.prompt?.type === "manual_code" && (
                <div className="oauth-manual-fallback">
                  <span className="oauth-fallback-hint">
                    {t("若浏览器未自动跳转完成，可手动粘贴重定向链接：")}
                  </span>
                  <div className="oauth-fallback-input-row">
                    <input
                      id="auth-answer"
                      disabled={busy}
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      value={answer}
                      placeholder={
                        login.prompt.placeholder || "http://127.0.0.1:1455/auth/callback"
                      }
                      onChange={(e) => setAnswer(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && answer.trim()) void respond();
                      }}
                      className="auth-input-field"
                    />
                    <button
                      type="button"
                      className="secondary compact-btn"
                      disabled={busy || !answer.trim()}
                      onClick={() => void respond()}
                    >
                      {t("提交回调链接")}
                    </button>
                  </div>
                </div>
              )}

              {(!login?.prompt || login.prompt.type === "manual_code") && (
                <div className="prompt-action-row">
                  {activeProvider?.configured && (
                    <button
                      type="button"
                      className="danger-outline-btn"
                      disabled={busy}
                      onClick={() => setConfirmDeleteProvider(activeProvider)}
                    >
                      <Trash2 size={13} />{t(" 解除当前授权")}</button>
                  )}
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={handleCancelLogin}
                  >
                    {t("取消")}</button>
                </div>
              )}
            </>
          )}

          {/* OAuth also requests select/text/secret prompts before its URL. */}
          {login?.prompt && (selectedMethod !== "oauth" || login.prompt.type !== "manual_code") && (
            <div className="auth-prompt-form">
              <label htmlFor="auth-answer" className="prompt-label">
                {selectedMethod === "oauth" ? <Globe size={14} /> : <Key size={14} />}
                <span>{login.prompt.message || t("输入 API Key")}</span>
              </label>

              {login.prompt.type === "select" ? (
                <SettingsSelect
                  id="auth-answer"
                  label={login.prompt.message || t("输入 API Key")}
                  disabled={busy}
                  value={answer}
                  options={[
                    { value: "", label: t("请选择选项...") },
                    ...(login.prompt.options ?? []).map(({ id, label, description }) => ({ value: id, label, description })),
                  ]}
                  onChange={setAnswer}
                />
              ) : (
                <div className="secret-input-wrap">
                  <input
                    id="auth-answer"
                    disabled={busy}
                    type={login.prompt.type !== "secret" || showKey ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    value={answer}
                    aria-invalid={credentialInputError ? true : undefined}
                    placeholder={
                      login.prompt.placeholder || (login.prompt.type === "secret" ? t("输入 API Key (如 sk-...)") : "")
                    }
                    onChange={(e) => setAnswer(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && answer.trim()) void respond();
                    }}
                    className="auth-input-field"
                  />
                  {login.prompt.type === "secret" && <button
                    type="button"
                    className="eye-toggle-btn"
                    onClick={() => setShowKey(!showKey)}
                    aria-label={showKey ? t("隐藏") : t("显示")}
                  >
                    {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>}
                </div>
              )}

              {credentialInputError && (
                <p className="auth-input-error" role="alert">
                  <AlertCircle size={13} />
                  <span>{credentialInputError}</span>
                </p>
              )}

              <div className="prompt-action-row">
                {activeProvider?.configured && (
                  <button
                    type="button"
                    className="danger-outline-btn"
                    disabled={busy}
                    onClick={() => setConfirmDeleteProvider(activeProvider)}
                  >
                    <Trash2 size={13} />{t(" 删除当前凭据")}</button>
                )}
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={handleCancelLogin}
                >
                  {t("取消")}</button>
                <button
                  type="button"
                  className="primary submit-key-btn"
                  disabled={busy || !answer.trim() || !!credentialInputError}
                  onClick={() => void respond()}
                >
                  <Check size={14} />{selectedMethod === "oauth" ? t("继续登录") : t(" 保存并绑定到 Pi")}</button>
              </div>
            </div>
          )}
        </div>
      );
    }

    return (
      <LoginPanelReveal key={activeProvider?.id}>
        <div className="active-login-panel" aria-live="polite">
          {content}
          {login?.error && (
            <div className="login-status-alert error">
              <AlertCircle size={16} />
              <span>{localizeError(login.error)}</span>
            </div>
          )}
          {error && (
            <div className="login-status-alert error">
              <AlertCircle size={15} />
              <span>{localizeError(error)}</span>
            </div>
          )}
        </div>
      </LoginPanelReveal>
    );
  }

  const credentialsExpanded = showConfigured && configuredProviders.length > 0;

  return (
    <div className="provider-settings-container">
      <div className="pi-auth-header-card">
        <div className="settings-card-title">
          <Key size={16} aria-hidden="true" />
          <h4 id="provider-settings-title">{t("Provider 认证")}</h4>
        </div>
        <div className="provider-search-box">
          <Search size={14} className="search-icon" aria-hidden="true" />
          <input
            ref={searchInput}
            type="text"
            aria-label={t("搜索 Provider...")}
            placeholder={t("搜索 Provider...")}
            value={searchQuery}
            onChange={e => {
              dismissSuccess();
              setSearchQuery(e.target.value);
              if (e.target.value.trim()) setProvidersExpanded(true);
            }}
          />
          {searchQuery && (
            <button
              type="button"
              className="icon-button-close"
              aria-label={t("清空搜索")}
              onClick={() => {
                dismissSuccess();
                setSearchQuery("");
                searchInput.current?.focus();
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {actionSuccess && (
        <div className="login-status-alert success" role="status">
          <CheckCircle2 size={15} />
          <span>{actionSuccess}</span>
        </div>
      )}

      <div className="provider-sections">
        <div className="configured-credentials-card">
          <button
            type="button"
            className="configured-card-header"
            disabled={!configuredProviders.length}
            aria-expanded={credentialsExpanded}
            onClick={() => { dismissSuccess(); setShowConfigured(!showConfigured); }}
          >
            <span className="configured-title-group">{t("已绑定的 Provider 凭据 (")}{catalog ? configuredProviders.length : "…"})</span>
            <ChevronDown size={16} className="provider-chevron" aria-hidden="true" />
          </button>
          <CollapsibleCardBody expanded={credentialsExpanded}>
            {() => (
              <div className="configured-list">
                {configuredProviders.map(p => renderProvider(p, "credentials"))}
              </div>
            )}
          </CollapsibleCardBody>
        </div>
        <button
          type="button"
          className="providers-grid-title"
          aria-expanded={showProviders}
          aria-description={t("点击任意 Provider 快速登录或配置 API Key。")}
          onClick={() => { dismissSuccess(); setProvidersExpanded(!showProviders); }}
        >
          <span>{t("支持的 Provider 列表")} ({catalog ? filteredProviders.length : "…"})</span>
          <ChevronDown size={16} className="provider-chevron" aria-hidden="true" />
        </button>
        <CollapsibleCardBody expanded={showProviders}>
          {() => (
            <div className="providers-card-grid">
              {filteredProviders.map(p => renderProvider(p, "providers"))}
              {catalog && filteredProviders.length === 0 && (
                <div className="provider-empty" role="status">{t("没有匹配的 Provider")}</div>
              )}
            </div>
          )}
        </CollapsibleCardBody>
      </div>

      {catalog?.warning && (
        <div className="login-status-alert warning">
          <AlertCircle size={15} />
          <span>{catalog.warning}</span>
        </div>
      )}

      {error && !loginPanelVisible && (
        <div className="login-status-alert error">
          <AlertCircle size={15} />
          <span>{localizeError(error)}</span>
        </div>
      )}

      {/* The transformed Settings panel would otherwise contain the fixed backdrop. */}
      {typeof document !== "undefined" && createPortal(<AnimatePresence>
        {confirmDeleteProvider && (
          <motion.div
            key="confirm-delete-backdrop"
            className="confirm-delete-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: "easeOut" }}
            onClick={() => setConfirmDeleteProvider(null)}
          >
            <motion.div
              key="confirm-delete-modal"
              className="confirm-delete-modal"
              ref={deleteDialogRef}
              tabIndex={-1}
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="confirm-delete-title"
              initial={{ opacity: 0, scale: 0.94, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 8 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="confirm-delete-header">
                <div className="confirm-delete-icon-wrap">
                  <Trash2 size={18} />
                </div>
                <div className="confirm-delete-titles">
                  <h4 id="confirm-delete-title">{t("确认移除该 API 凭据？")}</h4>
                  <p className="confirm-delete-subtitle">
                    {confirmDeleteProvider.authSource === "env"
                      ? t("检测到该凭据来自系统环境变量，确认后将在 Pi^n 中屏蔽")
                      : t("确认后将从 Pi^n 本地密钥库中彻底清除")}
                  </p>
                </div>
                <button
                  type="button"
                  className="confirm-close-btn"
                  onClick={() => setConfirmDeleteProvider(null)}
                  aria-label={t("取消并关闭")}
                >
                  <X size={15} />
                </button>
              </div>

              <div className="confirm-delete-body">
                <div className="confirm-delete-target-card">
                  <div className="target-provider-header">
                    <strong className="target-provider-name">
                      {confirmDeleteProvider.name}
                    </strong>
                    <code className="target-provider-id">
                      {confirmDeleteProvider.id}
                    </code>
                  </div>
                  <div className="target-provider-source">
                    {t("凭据来源:")}{" "}
                    {confirmDeleteProvider.authSource === "env" ? (
                      <span className="source-tag env">
                        {t("系统环境变量 (")}{confirmDeleteProvider.authEnvVar || "ENV"})
                      </span>
                    ) : (
                      <span className="source-tag local">{t("本地 auth.json")}</span>
                    )}
                  </div>
                </div>

                <p className="confirm-delete-warning">
                  {confirmDeleteProvider.authSource === "env"
                    ? t("屏蔽后，Pi^n 不再向此 Provider 发送请求，相关模型将从可用列表中隐藏。您随时可在下方 Provider 列表中点击“登录”输入新密钥重新激活。")
                    : t("清除后，该 Provider 下的所有模型将无法调用。您可以在下方列表中随时重新输入 API Key 绑定。")}
                </p>
              </div>

              <div className="confirm-delete-footer">
                <button
                  type="button"
                  className="secondary confirm-cancel-btn"
                  disabled={busy}
                  onClick={() => setConfirmDeleteProvider(null)}
                >
                  {t("取消")}</button>
                <button
                  type="button"
                  className="danger-btn confirm-action-btn"
                  disabled={busy}
                  onClick={async () => {
                    const target = confirmDeleteProvider;
                    setConfirmDeleteProvider(null);
                    await logout(target);
                  }}
                >
                  <Trash2 size={13} />{t(" 确认删除")}</button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>, document.body)}
    </div>
  );
}
