import { t } from "../i18n";
import type { SessionContext, TokenUsage } from "../types";
import { formatCacheHitRate, formatContextUsed, formatTokenCount } from "../utils/tokenUsage";

/** Backend-reported usage for the session details panel.
 *  The newest attempt receives the whole resumed session's total; an older
 *  attempt receives only the usage accumulated through it (callers omit the
 *  block when that prefix is unknown). `context` is a per-attempt snapshot,
 *  shown against the model's window. */
export function SessionTokenUsage({ usage, context, modelInfo, showTokens = true }: {
  usage?: TokenUsage | null;
  context?: SessionContext | null;
  modelInfo?: { model: string; thinkingLevel: string } | null;
  /** Older attempts omit an unknowable usage prefix but may still know context. */
  showTokens?: boolean;
}) {
  const showContext = showTokens || Boolean(context);
  // Output already includes reasoning; a zero may mean the provider omitted the breakdown.
  const reasoning = usage?.reasoning ?? 0;
  const reasoningDetail = Number.isSafeInteger(reasoning) && reasoning > 0
    ? ` (${formatTokenCount(reasoning)} Reasoning)` : "";
  return <>
    {showTokens && <>
      <div className="session-details-row">
        <span>Uncached Input: {formatTokenCount(usage?.input)}</span>
        <span>Output: {formatTokenCount(usage?.output)}{reasoningDetail}</span>
      </div>
      <div className="session-details-row">
        <span>Cached Input: {formatTokenCount(usage?.cacheRead)}</span>
        {/* Output in the cache row is the number of tokens written to cache. */}
        <span>Output: {formatTokenCount(usage?.cacheWrite)}</span>
        <span>Hit Rate: {formatCacheHitRate(usage)}</span>
      </div>
      {usage?.warming && <div className="session-details-row" title={t("保活用量已计入总量，不计入对话命中率。")}>
        <span>{t("后台保活 {0} 次", usage.warming.requests)}</span>
        <span>{t("新增消耗：{0}", formatTokenCount(usage.warming.consumedTokens))}</span>
        {typeof usage.warming.costUsd === 'number' && Number.isFinite(usage.warming.costUsd) &&
          <span>{t("估算费用：{0}", `$${usage.warming.costUsd.toFixed(4)}`)}</span>}
      </div>}
    </>}
    {(modelInfo || showContext) && (
      <div className="session-details-row">
        {modelInfo && <>
          <span>Model: {modelInfo.model}</span>
          <span>Thinking Level: {modelInfo.thinkingLevel}</span>
        </>}
        {showContext && <span>Context Used: {formatContextUsed(context)}</span>}
      </div>
    )}
  </>;
}
