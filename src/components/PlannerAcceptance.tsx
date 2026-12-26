import { t } from "../i18n";
import type { Acceptance, RequirementSource, Verdict } from "../services/apiContract.generated";

export function PlannerAcceptance({ review, onResize }: {
  review?: Acceptance;
  onResize?: (expanded: boolean, card: HTMLElement) => void;
}) {
  if (!review) return null;
  const title = {
    pending: t("正在验收"),
    passed: t("验收通过"),
    changes_requested: t("已要求返工"),
    unverified: t("验收未完成"),
  }[review.status];
  const sources: Record<RequirementSource, string> = {
    goal: t("原始目标"), followup: t("补充要求"), steer: t("执行中补充的要求"),
  };
  const verdicts: Record<Verdict, string> = {
    passed: t("检查通过"), failed: t("未满足"), unverified: t("未验证"),
  };
  const count = review.items.filter(item => item.verdict === "passed").length;
  return (
    <details className="planner-acceptance" data-status={review.status}
      onToggle={event => onResize?.(event.currentTarget.open, event.currentTarget)}>
      <summary>
        <strong>{title}</strong>{" "}
        {t("已通过 {0}/{1} 项", count, review.items.length)}
      </summary>
      <ol>
        {review.items.map(item => (
          <li key={item.id}>
            <span>{sources[item.source]}</span>{" · "}
            <strong data-verdict={item.verdict}>
              {item.verdict ? verdicts[item.verdict] : review.status === "pending" ? t("待检查") : t("未验证")}
            </strong>
            <p>{item.imageIndex !== undefined && <>{t("图片 {0}", item.imageIndex + 1)} · </>}{item.text}</p>
            {item.evidence && <p className="planner-evidence">{item.evidence}</p>}
          </li>
        ))}
      </ol>
    </details>
  );
}
