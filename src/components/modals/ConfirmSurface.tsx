import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { motion, useIsPresent, useReducedMotion } from "motion/react";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { dialogVeilMotion, largeDialogMotion } from "./dialogMotion";

export function ConfirmSurface({ children, className, titleId, descriptionId, onClose, initialFocus = null, role = "alertdialog", large = false }: {
  large?: boolean;
  children: ReactNode;
  className?: string;
  titleId: string;
  descriptionId?: string;
  role?: "dialog" | "alertdialog";
  onClose: () => void;
  initialFocus?: string | null;
}) {
  const reduceMotion = useReducedMotion();
  const isPresent = useIsPresent();
  const dialogRef = useDialogFocus<HTMLDivElement>({ open: true, onClose, initialFocus });
  const veilMotion = dialogVeilMotion(reduceMotion);
  const surfaceMotion = large ? largeDialogMotion(reduceMotion) : {
    initial: { opacity: 0, scale: reduceMotion ? 1 : 0.96, y: reduceMotion ? 0 : 8 },
    animate: { opacity: 1, scale: 1, y: 0 },
    exit: { opacity: 0, scale: reduceMotion ? 1 : 0.97, y: reduceMotion ? 0 : 6 },
    transition: { duration: reduceMotion ? 0 : 0.18, ease: [0.16, 1, 0.3, 1] as const },
  };

  const content = (
    <div
      className="modal-backdrop subtle-backdrop confirm-backdrop"
      inert={!isPresent || undefined}
      style={!isPresent ? { pointerEvents: "none" } : undefined}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && isPresent) onClose();
      }}
    >
      <motion.div className="modal-backdrop-tint" aria-hidden="true" {...veilMotion} />
      <motion.div
        className={className ? `confirm-dialog ${className}` : "confirm-dialog"}
        ref={dialogRef}
        tabIndex={-1}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        {...surfaceMotion}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </motion.div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
