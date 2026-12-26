import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { locale, t } from "../../i18n";
import { useUsageVisibility } from "../../services/displayPreferences";
import { openExternalUrl } from "../../services/externalLink";
import type { ProviderUsage, UsageProvider, UsageWindow } from "../../../engine/contracts/provider-usage";
import { providerAuth } from "../../services/providerAuth";
import type { UsageSession } from "../../services/providerUsage";
import type { RunIndicator } from "../../services/runIndicators";
import "./ProviderUsageRings.css";

const dashboards = {
  anthropic: "https://claude.ai/settings/usage",
  "openai-codex": "https://chatgpt.com/settings/usage?tab=overview",
};

type Props = { runIndicators: Record<string, RunIndicator> };
type RingProps = Props & { provider: UsageProvider };

export function ProviderUsageRings(props: Props) {
  const visible = useUsageVisibility();
  return <>
    {visible.claude && <UsageRing provider="anthropic" {...props} />}
    {visible.codex && <UsageRing provider="openai-codex" {...props} />}
  </>;
}

function UsageRing(props: RingProps) {
  const session = useSyncExternalStore(providerAuth.subscribeCatalog, () => providerAuth.usageSession(props.provider), () => null);
  return session && <UsageIndicator key={session.id} session={session} runIndicators={props.runIndicators} />;
}

function quotaClass(limit: UsageWindow) {
  return limit.remaining < 10 ? "provider-usage-low" : undefined;
}

function Arc({ limit, radius }: { limit: UsageWindow; radius: number }) {
  return (
    <g className={quotaClass(limit)} fill="none" stroke="currentColor" transform="rotate(-90 12 12)">
      <circle cx="12" cy="12" r={radius} opacity=".2" />
      {limit.remaining > 0 && <circle cx="12" cy="12" r={radius} pathLength="100"
        strokeDasharray={`${limit.remaining} 100`} strokeLinecap="round" />}
    </g>
  );
}

function UsageGlyph({ usage }: { usage?: ProviderUsage }) {
  const { weekly, fiveHour } = usage ?? {};
  // Convert 1.4 CSS pixels to viewBox units without changing the dash spacing.
  const strokeWidth = 1.4 * 24 / 18;
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" strokeWidth={strokeWidth} aria-hidden="true">
      {weekly && <Arc limit={weekly} radius={10} />}
      {fiveHour && <Arc limit={fiveHour} radius={weekly ? 6 : 10} />}
      {!weekly && !fiveHour && <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor"
        strokeDasharray="2 3.24" opacity=".5" />}
      {weekly && !fiveHour && <rect className={quotaClass(weekly)} x="8.5" y="8.5" width="7" height="7" rx="1.6"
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

function UsageIndicator({ session, runIndicators }: Props & { session: UsageSession }) {
  const { provider } = session;
  const usage = useSyncExternalStore(session.subscribe, session.getSnapshot, () => null);
  useEffect(() => session.observeRuns(runIndicators), [session, runIndicators]);
  const id = useId();
  const claude = provider === "anthropic";
  const label = claude ? t("Claude 剩余额度") : t("Codex 剩余额度");
  const triggerRef = useRef<HTMLSpanElement>(null);
  const manageRef = useRef<HTMLButtonElement>(null);
  const manageUsage = () => { void openExternalUrl(dashboards[provider]); };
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
      if (document.activeElement === manageRef.current) triggerRef.current?.focus();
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
        if (event.pointerType !== "touch" && !manageRef.current?.matches(":focus-visible")) setAnchor(null);
      }}
      onBlur={event => {
        if (event.relatedTarget !== triggerRef.current && event.relatedTarget !== manageRef.current) setAnchor(null);
      }}>
      <span ref={triggerRef} role="img" tabIndex={0} className="sidebar-usage-ring" aria-label={label}
        aria-describedby={anchor ? id : undefined}
        onMouseDown={event => event.preventDefault()}
        onClick={event => showDetails(event.currentTarget)}
        onFocus={event => {
          if (!anchor && event.currentTarget.matches(":focus-visible")) showDetails(event.currentTarget);
        }}
        onKeyDown={event => {
          if (event.key === "Tab" && !event.shiftKey && manageRef.current) {
            event.preventDefault();
            manageRef.current.focus();
          }
        }}>
        <UsageGlyph usage={data} />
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
                <span>{data.credits === "unlimited" ? t("不限量") : data.credits.toLocaleString(locale)}</span>
              </div>}
            </div>
            <button ref={manageRef} type="button" onClick={manageUsage} tabIndex={-1}
              onKeyDown={event => {
                // Resume the sidebar's tab order instead of the portal's at the end of body.
                if (event.key !== "Tab") return;
                if (event.shiftKey) event.preventDefault();
                triggerRef.current?.focus();
              }}>{t("管理用量")}</button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
