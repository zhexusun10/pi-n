import type { RefObject } from "react";
import { motion, useReducedMotion } from "motion/react";
import { t } from "../../i18n";
import { CHANGES_SPLIT_RATIO_STORAGE_KEY, DEFAULT_CHANGES_SPLIT_RATIO, useWorkbenchResizer } from "../../hooks/useWorkbenchResizer";
import { GraphPaneAperture, GraphPanePresence, PaneResizer } from "../views/workbench/PaneMotion";
import { LocalChangesPane, type LocalReview } from "./LocalChangesPane";

/** Home has no graph workbench. Use the same divider and persisted width
 * alongside the existing landing screen, without remounting its draft. */
export default function LandingChangesPane({ review, stageRef }: {
  review: LocalReview;
  stageRef: RefObject<HTMLDivElement | null>;
}) {
  const reduceMotion = useReducedMotion();
  const resize = useWorkbenchResizer({
    containerRef: stageRef, onCollapse: review.onClose,
    storageKey: CHANGES_SPLIT_RATIO_STORAGE_KEY, defaultRatio: DEFAULT_CHANGES_SPLIT_RATIO,
  });
  return <GraphPanePresence>
    <PaneResizer isResizing={resize.isResizing} reduceMotion={reduceMotion} splitRatio={resize.splitRatio}
      onStartResize={resize.handleStartResize} onResizeKeyDown={resize.handleResizeKeyDown}
      onResetResizer={resize.handleResetResizer} label={t("调整文件变更面板宽度")} />
    <GraphPaneAperture>
      <motion.div className="graph-pane" initial={reduceMotion ? false : { opacity: 0 }}
        animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: reduceMotion ? 0 : 0.45, ease: [0.22, 1, 0.36, 1] }}>
        <LocalChangesPane review={review} hasGraphPane={false} onClose={review.onClose} />
      </motion.div>
    </GraphPaneAperture>
  </GraphPanePresence>;
}
