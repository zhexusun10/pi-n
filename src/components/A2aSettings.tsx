import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Copy } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { localizeError, t } from '../i18n';
import { changeA2aAccess, readA2aSettings, type A2aView } from '../services/a2aSettings';
import { SettingsReveal } from './ui/SettingsReveal';
import { copyTextToClipboard } from '../services/externalLink';
import { SettingsRefreshButton } from './ui/SettingsRefreshButton';

const example = JSON.stringify({
  agents: { reviewer: { url: 'https://agent.example.org', tokenEnv: 'REVIEWER_TOKEN' } },
}, null, 2);
const tokenVariable = 'PI_N_A2A_TOKEN';

function CopyButton({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    if (copied === undefined) return;
    const timer = setTimeout(() => setCopied(undefined), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const status = copied === undefined ? label : copied ? t('已复制') : t('复制失败，请检查剪贴板权限。');
  const Icon = copied === undefined ? Copy : copied ? Check : AlertCircle;
  return <button type="button" className="icon-button" aria-label={status} title={status}
    onClick={async () => setCopied(await copyTextToClipboard(value))}>
    <Icon size={14} aria-hidden="true" />
  </button>;
}

function Field({ label, value, copy }: { label: string; value: string; copy: string }) {
  return <div className="acp-command">
    <span>{label}</span>
    <code>{value}</code>
    <CopyButton label={copy} value={value} />
  </div>;
}

function ClientSetup({ view }: { view: A2aView }) {
  const { agents, configFile } = view;
  return <div className="a2a-panel">
    {agents === null ? <p className="settings-language-error" role="alert">
      {t('无法读取 a2a.json。请检查文件格式和访问权限，然后刷新。')}
    </p> : agents.length ? <div className="acp-command">
      <span>{t('远端 Agent')}</span>
      <ul className="a2a-agents">{agents.map(agent => <li key={agent}><code>{agent}</code></li>)}</ul>
    </div> : <p className="section-desc">{t('还没有配置 Agent。请在下方路径创建 a2a.json，将示例地址替换为受信任的 Agent 地址。')}</p>}
    <Field label={t('配置文件')} value={configFile} copy={t('复制路径')} />
    <div className="acp-command a2a-example">
      <span>{t('配置示例')}</span>
      <CopyButton label={t('复制示例')} value={example} />
    </div>
    <pre><code>{example}</code></pre>
    <p className="section-desc">{t('将示例合并到已有配置中。tokenEnv 只填环境变量名，不要填令牌。')}</p>
    {!!agents?.length && <p className="section-desc">{t('新会话示例：“用 a2a 把这次改动交给 {0} 审查。”', agents[0])}</p>}
  </div>;
}

function ServerSetup({ serve, cardUrl }: Pick<A2aView, 'serve' | 'cardUrl'>) {
  return <div className="a2a-panel">
    <p className="section-desc">{t('在目标目录的终端中设置至少 32 个字符的随机令牌，再运行启动命令。')}</p>
    <Field label={t('令牌变量')} value={tokenVariable} copy={t('复制变量名')} />
    <Field label={t('启动命令')} value={serve} copy={t('复制命令')} />
    <Field label="Agent Card" value={cardUrl} copy={t('复制地址')} />
  </div>;
}

function Setup({ view, busy, disabled, onRefresh }: {
  view: A2aView; busy: boolean; disabled: boolean; onRefresh: () => void;
}) {
  const [server, setServer] = useState(false);
  const reduced = useReducedMotion();
  const group = useId();
  const body = useRef<HTMLDivElement>(null);

  // Reveal the instructions in short windows without scrolling the app
  // behind the modal or moving the direction switch out of reach.
  useLayoutEffect(() => {
    const panel = body.current?.closest('.a2a-settings');
    const pane = panel?.closest('.settings-sections');
    if (!panel || !pane) return;
    const observer = new ResizeObserver(() => {
      if (!panel.contains(document.activeElement)) return;
      const area = pane.getBoundingClientRect();
      const bounds = panel.getBoundingClientRect();
      if (bounds.top >= area.bottom) return;
      const shift = Math.min(bounds.top - area.top - 10, bounds.bottom - area.bottom + 10);
      if (shift > 0) pane.scrollTop += shift;
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, []);

  return <div ref={body} className="a2a-body">
    <div className="settings-toggle-row settings-select-row a2a-toolbar">
      <span><strong>{t('任务方向')}</strong></span>
      <div className="settings-theme-options" role="radiogroup" aria-label={t('A2A 任务方向')}>
        {([[false, t('调用远端')], [true, t('接收任务')]] as const).map(([receive, label]) =>
          <label key={label}>
            <input type="radio" name={group} checked={server === receive} onChange={() => setServer(receive)} />
            {server === receive && <motion.span className="settings-theme-indicator" aria-hidden="true"
              layoutId={reduced ? undefined : group} transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }} />}
            {label}
          </label>)}
      </div>
      <SettingsRefreshButton label={t('刷新 A2A 配置')} busy={busy} disabled={disabled}
        onRefresh={onRefresh} />
    </div>
    <motion.div key={server ? 'server' : 'client'} initial={reduced ? false : { opacity: 0, x: server ? 8 : -8 }}
      animate={{ opacity: 1, x: 0 }} transition={{ duration: reduced ? 0 : 0.18, ease: 'easeOut' }}>
      {server ? <ServerSetup serve={view.serve} cardUrl={view.cardUrl} />
        : <ClientSetup view={view} />}
    </motion.div>
  </div>;
}

export function A2aSettings({ disabled, visible }: { disabled: boolean; visible: boolean }) {
  const [view, setView] = useState<A2aView>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const id = useId();
  const enabled = view?.enabled === true;
  const locked = disabled || saving || reading || !view;

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    setReading(true);
    readA2aSettings(controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setView(data);
      setError('');
    }, reason => {
      if (!controller.signal.aborted) setError(String(reason));
    }).finally(() => {
      if (!controller.signal.aborted) setReading(false);
    });
    return () => controller.abort();
  }, [visible, refresh]);

  const change = async (next: boolean) => {
    if (locked || !view) return;
    setError('');
    setSaving(true);
    setView({ ...view, enabled: next });
    try { setView(await changeA2aAccess(next)); }
    catch (reason) { setView(view); setError(String(reason)); }
    finally { setSaving(false); }
  };
  const reload = () => setRefresh(n => n + 1);

  return <div className="settings-group-surface a2a-settings" aria-busy={reading || saving}>
    <label className="settings-toggle-row">
      <span><strong>{t('启用 A2A 接入')}</strong></span>
      <input type="checkbox" aria-label={t('启用 A2A 接入')} aria-controls={id}
        checked={enabled} disabled={locked} onChange={event => void change(event.target.checked)} />
    </label>
    <div id={id}>
      <SettingsReveal>{enabled && view &&
        <Setup view={view} busy={reading} disabled={disabled || saving} onRefresh={reload} />}
      </SettingsReveal>
    </div>
    {error && <p className="settings-language-error a2a-error" role="alert">{localizeError(error)}
      {!enabled && <SettingsRefreshButton label={t('刷新 A2A 配置')} busy={reading} disabled={disabled || saving} onRefresh={reload} />}
    </p>}
  </div>;
}
