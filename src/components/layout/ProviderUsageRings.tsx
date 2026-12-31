import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { locale, localizeError, t } from "../../i18n";
import { useCodexAccountSwitch } from "../../hooks/useProviderLogin";
import { useUsageVisibility } from "../../services/displayPreferences";
import { openExternalUrl } from "../../services/externalLink";
import type { ProviderUsage, UsageProvider, UsageWindow } from "../../../engine/contracts/provider-usage";
import { providerAuth } from "../../services/providerAuth";
import type { UsageSession } from "../../services/providerUsage";
import type { RunIndicator } from "../../services/runIndicators";
import { CopyButton } from "../ui/CopyButton";
import "./ProviderUsageRings.css";

type Props = { runIndicators: Record<string, RunIndicator> };
type RingProps = Props & { accountSwitch?: ReturnType<typeof useCodexAccountSwitch> };

export function ProviderUsageRings({ collapsed, ...props }: Props & { collapsed: boolean }) {
  const visible = useUsageVisibility();
  // Opening the browser dismisses the flyout, and a new login replaces the
  // usage session. Neither should tear down the sign-in or its catalog refresh.
  const accountSwitch = useCodexAccountSwitch();
  if (collapsed) return null;
  return <>
    {visible.claude && <UsageRing provider="anthropic" {...props} />}
    {visible.codex && <UsageRing provider="openai-codex" accountSwitch={accountSwitch} {...props} />}
  </>;
}

function UsageRing({ provider, ...props }: RingProps & { provider: UsageProvider }) {
  const session = useSyncExternalStore(providerAuth.subscribeCatalog, () => providerAuth.usageSession(provider), () => null);
  return session && <UsageIndicator key={session.id} session={session} {...props} />;
}

function quotaClass(limit: UsageWindow) {
  return limit.remaining < 10 ? "provider-usage-low" : undefined;
}

const circle = { cx: 12, cy: 12, transform: "rotate(-90 12 12)" };
const arcShapes = {
  outer: { ...circle, r: 10 },
  inner: { ...circle, r: 6 },
  // Both Codex arcs fill from left to right on the same circle, with gaps at the sides.
  top: { d: "M4.34 5.57 A10 10 0 0 1 19.66 5.57" },
  bottom: { d: "M2.15 10.26 A10 10 0 1 0 21.85 10.26" },
};

function Arc({ limit, position }: { limit: UsageWindow; position: keyof typeof arcShapes }) {
  const shape = arcShapes[position];
  const Shape = "d" in shape ? "path" : "circle";
  return (
    <g fill="none" stroke="currentColor" strokeLinecap="round">
      <Shape {...shape} opacity=".2" />
      {limit.remaining > 0 && <Shape {...shape} className={quotaClass(limit)}
        pathLength="100" strokeDasharray={`${limit.remaining} 100`} />}
    </g>
  );
}

function UsageGlyph({ provider, usage }: { provider: UsageProvider; usage?: ProviderUsage }) {
  const { weekly, fiveHour } = usage ?? {};
  const codex = provider === "openai-codex";
  const single = weekly && fiveHour ? null : weekly ?? fiveHour;
  const strokeWidth = 1.4 * 24 / 18;
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" strokeWidth={strokeWidth} aria-hidden="true">
      {weekly && fiveHour && <>
        <Arc limit={fiveHour} position={codex ? "top" : "inner"} />
        <Arc limit={weekly} position={codex ? "bottom" : "outer"} />
      </>}
      {single && <Arc limit={single} position="outer" />}
      {!weekly && !fiveHour && <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor"
        strokeDasharray="2 3.24" opacity=".5" />}
      {(weekly || fiveHour) && (codex || !fiveHour) && <rect x="8.5" y="8.5" width="7" height="7" rx="1.6"
        fill="currentColor" opacity=".48" transform="rotate(45 12 12)" />}
    </svg>
  );
}

function LimitRow({ label, limit }: { label: string; limit: UsageWindow }) {
  const reset = limit.resetsAt && new Date(limit.resetsAt * 1000).toLocaleString(locale, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  return (
    <div className="provider-usage-row">
      <span>{label}</span>
      <span className={quotaClass(limit)}>{t("剩余 {0}%", limit.remaining.toLocaleString(locale, { maximumFractionDigits: 2 }))}</span>
      {reset && <small>{t("{0} 重置", reset)}</small>}
    </div>
  );
}

function flyoutPosition(trigger: HTMLElement) {
  const { left, width, top } = trigger.getBoundingClientRect();
  const panelWidth = Math.min(242, window.innerWidth - 16);
  return {
    width: panelWidth,
    left: Math.max(8, Math.min(left + (width - panelWidth) / 2, window.innerWidth - panelWidth - 8)),
    bottom: window.innerHeight - top - 1,
  };
}

function ExtraSpend({ extra }: { extra: NonNullable<ProviderUsage["extra"]> }) {
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: extra.currency });
  return <div className="provider-usage-row">
    <span>{t("额外用量费用")}</span>
    <span>{money.format(extra.used)}{extra.limit != null && ` / ${money.format(extra.limit)}`}</span>
  </div>;
}

function UsageIndicator({ session, runIndicators, accountSwitch }: RingProps & { session: UsageSession }) {
  const { provider } = session;
  const usage = useSyncExternalStore(session.subscribe, session.getSnapshot, () => null);
  useEffect(() => session.observeRuns(runIndicators), [session, runIndicators]);
  const id = useId();
  const claude = provider === "anthropic";
  const label = claude ? t("Claude 剩余额度") : t("Codex 剩余额度");
  const triggerRef = useRef<HTMLSpanElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const signInUrl = accountSwitch?.url;
  const deviceCode = accountSwitch?.deviceCode;
  const [anchor, setAnchor] = useState<ReturnType<typeof flyoutPosition> | null>(null);
  const showDetails = (trigger: HTMLElement) => {
    session.hover();
    setAnchor(flyoutPosition(trigger));
  };

  useEffect(() => {
    if (!anchor) return;
    const dismiss = () => setAnchor(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (actionsRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
      dismiss();
    };
    const onOutside = (event: PointerEvent) => {
      if (event.target instanceof Element && !triggerRef.current?.contains(event.target) &&
          !event.target.closest(".provider-usage-flyout")) dismiss();
    };
    window.addEventListener("pointerdown", onOutside, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      window.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [anchor]);

  if (usage === null) return null;
  const data = usage === "error" ? undefined : usage;
  return (
    <div className="provider-usage" data-provider={provider}
      onPointerEnter={event => {
        if (event.pointerType !== "touch" && !event.buttons) showDetails(event.currentTarget);
      }}
      onPointerLeave={event => {
        if (event.pointerType !== "touch" && !actionsRef.current?.querySelector(":focus-visible")) setAnchor(null);
      }}
      onBlur={event => {
        if (event.relatedTarget !== triggerRef.current && !actionsRef.current?.contains(event.relatedTarget)) setAnchor(null);
      }}>
      <span ref={triggerRef} role="img" tabIndex={0} className="sidebar-usage-ring" aria-label={label}
        aria-describedby={anchor ? id : undefined}
        onMouseDown={event => event.preventDefault()}
        onClick={event => showDetails(event.currentTarget)}
        onFocus={event => {
          if (!anchor && event.currentTarget.matches(":focus-visible")) showDetails(event.currentTarget);
        }}
        onKeyDown={event => {
          if (event.key !== "Tab" || event.shiftKey) return;
          const first = actionsRef.current?.querySelector("button");
          if (first) {
            event.preventDefault();
            first.focus();
          }
        }}>
        <UsageGlyph provider={provider} usage={data} />
      </span>
      {anchor && createPortal(
        <div className="provider-usage-flyout" style={anchor}>
          <div className="provider-usage-card">
            <div id={id}>
              <div className="provider-usage-plan">
                {data?.plan ? t("额度来源：你的 {0} 套餐", data.plan) : label}
              </div>
              {!data && <div className="provider-usage-row">
                {usage !== "error" ? t("正在加载…") : claude ? t("暂时无法获取 Claude 额度") : t("暂时无法获取 Codex 额度")}
              </div>}
              {data?.fiveHour && <LimitRow label={t("5 小时限额")} limit={data.fiveHour} />}
              {data?.weekly && <LimitRow label={t("每周限额")} limit={data.weekly} />}
              {data?.sonnet && <LimitRow label={t("{0} 每周限额", "Sonnet")} limit={data.sonnet} />}
              {data?.opus && <LimitRow label={t("{0} 每周限额", "Opus")} limit={data.opus} />}
              {data?.extra && <ExtraSpend extra={data.extra} />}
              {data?.credits != null && <div className="provider-usage-row">
                <span>{t("额外额度")}</span>
                <span>{typeof data.credits === "number" ? data.credits.toLocaleString(locale)
                  : data.credits === "unlimited" ? t("不限量") : t("可用")}</span>
              </div>}
            </div>
            {accountSwitch?.error && <div className="provider-usage-error" role="alert">
              {localizeError(accountSwitch.error)}
            </div>}
            {(data?.email || accountSwitch) && <div ref={actionsRef} data-copy-scope="" className="provider-usage-actions" onKeyDown={event => {
              if (event.key !== "Tab" || !(event.target instanceof HTMLButtonElement)) return;
              const next = event.shiftKey ? event.target.previousElementSibling : event.target.nextElementSibling;
              // Resume the sidebar's tab order instead of the portal's at the end of body.
              if (next instanceof HTMLButtonElement || event.shiftKey) event.preventDefault();
              (next instanceof HTMLButtonElement ? next : triggerRef.current)?.focus();
            }}>
              {deviceCode ? <>
                <span className="provider-usage-code" role="status">
                  {t("设备码：")} <code tabIndex={-1}>{deviceCode}</code>
                </span>
                <CopyButton label={t("复制设备码")} value={deviceCode} tabIndex={-1} />
              </> : data?.email && <span className="provider-usage-email">{data.email}</span>}
              {accountSwitch && <button type="button" onClick={accountSwitch.toggle} tabIndex={-1}>
                {accountSwitch.switching ? t("取消登录") : t("切换账号")}
              </button>}
              {signInUrl && <button type="button" tabIndex={-1} onClick={() => void openExternalUrl(signInUrl)}>
                {t("在浏览器中打开授权页面")}
              </button>}
            </div>}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
