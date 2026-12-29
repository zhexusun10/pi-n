import { useId, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { motion, useIsPresent, useReducedMotion, type Transition } from 'motion/react';
import { useDialogFocus } from '../hooks/useDialogFocus';
import { t } from '../i18n';

export function ExtensionConfigDialog({ title, enabled, busy, reading = false, onClose, children }: {
  title: string; enabled: boolean; busy: boolean; reading?: boolean; onClose: () => void; children: ReactNode;
}) {
  const heading = useId();
  const present = useIsPresent();
  const reduceMotion = useReducedMotion();
  const enter: Transition = { duration: reduceMotion ? 0 : 0.18, ease: [0.22, 1, 0.36, 1] };
  const leave: Transition = { duration: reduceMotion ? 0 : 0.14, ease: [0.4, 0, 1, 1] };
  const close = () => { if (!busy) onClose(); };
  const ref = useDialogFocus<HTMLDivElement>({ open: true, onClose: close, initialFocus: '.extension-config-close' });
  return createPortal(<motion.div className="modal-backdrop confirm-backdrop extension-config-backdrop"
    initial={reduceMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }} transition={enter}
    exit={{ opacity: 0, transition: leave }}
    inert={!present} style={{ pointerEvents: present ? undefined : 'none' }}
    onMouseDown={event => { if (event.target === event.currentTarget && present) close(); }}>
    <motion.div className="extension-config-dialog" role="dialog" aria-modal="true" aria-busy={reading || busy}
      aria-labelledby={heading} ref={ref} tabIndex={-1}
      initial={reduceMotion ? false : { scale: 0.98 }} animate={{ scale: 1 }} transition={enter}
      exit={{ scale: reduceMotion ? 1 : 0.985, transition: leave }}>
      <header>
        <h3 id={heading}>{title}</h3>
        {(reading || busy) && <span className="extension-config-progress" role="status">
          {reading ? t('正在加载…') : t('正在保存…')}
        </span>}
        <button type="button" className="icon-button extension-config-close" aria-label={t('关闭弹窗')} disabled={busy} onClick={close}><X size={17}/></button>
      </header>
      <div className="extension-config-body">
        {!enabled && <p>{t('扩展已停用，添加后配置生效。')}</p>}
        {children}
      </div>
    </motion.div>
  </motion.div>, document.body);
}
