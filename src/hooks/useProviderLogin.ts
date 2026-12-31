import { useEffect, useMemo, useRef, useState } from "react";
import { t } from "../i18n";
import { isRemoteWorkbench } from "../services/desktopPlatform";
import { copyTextToClipboard, openExternalUrl, resolveExternalHttpUrl } from "../services/externalLink";
import { providerAuth, type LoginState } from "../services/providerAuth";

type Method = "api_key" | "oauth";
type Attempt = {
  id?: string;
  submitting: boolean;
  revision: number;
  opened: Set<string>;
};

function authorizationUrl(event: LoginState["events"][number]) {
  const url = event.type === "auth_url" ? event.url : event.type === "device_code" ? event.verificationUri : undefined;
  return url ? resolveExternalHttpUrl(url) : null;
}

function cancel(id?: string) {
  if (id) void providerAuth.cancel(id).catch(() => {});
}

// The caller owns presentation; the attempt owns the backend job, browser launches
// and polling, even when its prompt or authorization link isn't currently visible.
export function useProviderLogin(setError: (message: string) => void, {
  enabled = true, quickSwitch = false,
}: { enabled?: boolean; quickSwitch?: boolean } = {}) {
  const active = useRef<Attempt | null>(null);
  const [login, setLogin] = useState<LoginState>();
  const [selectedMethod, setSelectedMethod] = useState<Method>("api_key");
  const [busy, setBusy] = useState(false);
  const pending = login?.status === "pending";

  function stop() {
    cancel(active.current?.id);
    active.current = null;
  }

  useEffect(() => stop, []);

  function reset() {
    stop();
    setBusy(false);
    setLogin(undefined);
  }

  function accept(attempt: Attempt, next: LoginState) {
    attempt.id = next.status === "pending" ? next.id : undefined;
    // The host retains event history after a timeout. Don't offer expired
    // codes or authorization links, but keep any informational messages.
    setLogin(next.status === "pending" ? next : {
      ...next, events: next.events.filter(event => event.type !== "device_code" && event.type !== "auth_url"),
    });
  }

  async function start(provider: string, method: Method) {
    if (active.current?.submitting) return;
    stop();
    const attempt: Attempt = { submitting: true, revision: 0, opened: new Set() };
    active.current = attempt;
    setBusy(true);
    setError("");
    setLogin(undefined);
    setSelectedMethod(method);
    try {
      const next = await providerAuth.login(provider, method);
      if (active.current !== attempt) {
        if (next.status === "pending") cancel(next.id);
        return;
      }
      accept(attempt, next);
    } catch (error) {
      if (active.current === attempt) setError(String(error));
    } finally {
      attempt.submitting = false;
      if (active.current === attempt) setBusy(false);
    }
  }

  async function respond(value: string, onRejected?: () => void) {
    const attempt = active.current;
    if (!attempt || attempt.submitting || !login?.prompt || attempt.id !== login.id) return;
    attempt.submitting = true;
    attempt.revision++;
    setBusy(true);
    setError("");
    try {
      const next = await providerAuth.respond(login.id, login.prompt.id, value);
      if (active.current === attempt) accept(attempt, next);
    } catch (error) {
      if (active.current === attempt) {
        onRejected?.();
        setError(String(error));
      }
    } finally {
      attempt.submitting = false;
      if (active.current === attempt) setBusy(false);
    }
  }

  // Codex's browser callback goes to localhost on the browsing device, not
  // the Radius host. Local Settings still lets the user choose either method.
  const codex = selectedMethod === "oauth" && login?.provider === "openai-codex";
  const remoteCodex = codex && isRemoteWorkbench();
  const autoMethod = remoteCodex ? "device_code" : codex && quickSwitch ? "browser" : undefined;
  useEffect(() => {
    if (!enabled || !pending || !autoMethod || login.prompt?.type !== "select") return;
    if (login.prompt.options?.some(option => option.id === autoMethod)) {
      void respond(autoMethod, reset);
    } else {
      reset();
      setError(autoMethod === "device_code" ? t("无法使用设备码登录，请在主机上登录。") : t("无法使用浏览器登录，请在设置中重新授权。"));
    }
  }, [enabled, pending, autoMethod, login?.id, login?.prompt?.id]);

  const device = remoteCodex && pending ? login.events.find(event => event.type === "device_code") : undefined;
  const deviceCode = device?.userCode;
  const deviceUrl = device && authorizationUrl(device);
  useEffect(() => {
    if (!enabled || !deviceCode || !deviceUrl || !document.hasFocus()) return;
    // Polls recreate the event list. Only a new code or login starts another
    // copy. Leave the manual actions available if the iframe lacks permission.
    const controller = new AbortController();
    const abort = () => controller.abort();
    window.addEventListener("blur", abort, { once: true, signal: controller.signal });
    void copyTextToClipboard(deviceCode, controller.signal).then(copied => {
      if (copied && !controller.signal.aborted) void openExternalUrl(deviceUrl);
    });
    return abort;
  }, [enabled, login?.id, deviceCode, deviceUrl]);

  const urls = useMemo(() => selectedMethod === "oauth" && pending && !remoteCodex
    ? login.events.map(authorizationUrl).filter(url => url !== null) : [], [login, selectedMethod, pending, remoteCodex]);
  useEffect(() => {
    const attempt = active.current;
    if (!enabled || !attempt) return;
    // Polls repeat the same events. Keep a clickable fallback for blocked popups.
    for (const url of urls) {
      if (attempt.opened.has(url)) continue;
      attempt.opened.add(url);
      void openExternalUrl(url);
    }
  }, [enabled, urls]);

  useEffect(() => {
    const attempt = active.current;
    if (!enabled || !attempt || !pending) return;
    const id = login.id;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (stopped || active.current !== attempt || attempt.id !== id) return;
      if (attempt.submitting) { timer = setTimeout(poll, 700); return; }
      // A response to the prompt supersedes any poll already in flight.
      const revision = attempt.revision;
      try {
        const next = await providerAuth.poll(id);
        if (stopped || active.current !== attempt) return;
        if (revision === attempt.revision) accept(attempt, next);
      } catch (error) {
        if (stopped || active.current !== attempt) return;
        if (revision === attempt.revision) {
          reset();
          setError(String(error));
          return;
        }
      }
      if (attempt.id) timer = setTimeout(poll, 700);
    };
    timer = setTimeout(poll, 300);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [enabled, login?.id, pending, setError]);

  // Don't flash a chooser that the user can't interact with while we answer it.
  const visibleLogin = autoMethod && login?.prompt?.type === "select" ? { ...login, prompt: null } : login;
  return { login: visibleLogin, selectedMethod, pending, busy, start, respond, reset, deviceCode, authUrl: deviceUrl ?? urls[0] };
}

export function useCodexAccountSwitch() {
  const [error, setError] = useState("");
  const auth = useProviderLogin(setError, { quickSwitch: true });
  const { login } = auth;
  useEffect(() => {
    if (login?.status === "complete") {
      auth.reset();
      void providerAuth.catalog(true).catch(err => setError(String(err)));
    }
  }, [login?.id, login?.status]);

  const switching = auth.busy || auth.pending;
  return {
    switching,
    toggle: switching ? auth.reset : () => void auth.start("openai-codex", "oauth"),
    url: auth.authUrl,
    deviceCode: auth.deviceCode,
    error: error || login?.error,
  };
}
