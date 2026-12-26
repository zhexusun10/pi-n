import type { ReactNode } from 'react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';

function RevealPanel({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion();
  const present = useIsPresent();
  const collapsed = { gridTemplateRows: '0fr', opacity: 0 };
  return <motion.div className="settings-reveal" inert={!present} aria-hidden={!present || undefined}
    initial={reduced ? false : collapsed} animate={{ gridTemplateRows: '1fr', opacity: 1 }} exit={collapsed}
    transition={{ duration: reduced ? 0 : 0.22, ease: [0.25, 1, 0.5, 1] }}>
    <div className="settings-reveal-clip">{children}</div>
  </motion.div>;
}

export function SettingsReveal({ children }: { children: ReactNode }) {
  return <AnimatePresence initial={false}>{children && <RevealPanel>{children}</RevealPanel>}</AnimatePresence>;
}
