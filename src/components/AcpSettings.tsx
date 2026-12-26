import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Plug } from 'lucide-react';
import { SettingsRefreshButton } from './ui/SettingsRefreshButton';
import { localizeError, t } from '../i18n';
import { addToT3, changeAcpSettings, readAcpSettings, type AcpSettings, type AcpView, type T3SetupResult } from '../services/acpSettings';
import { A2aSettings } from './A2aSettings';
import { copyTextToClipboard } from '../services/externalLink';
import { SettingsSelect } from './ui/SettingsSelect';
import { SettingsReveal } from './ui/SettingsReveal';

function setupMessage(result: T3SetupResult) {
  switch (result.status) {
    case 'added': return t('已添加 Piⁿ。请在 T3 Code 的模型列表中选择 Piⁿ。');
    case 'exists': return t('已配置实例 {0}，无需重复添加。', result.instanceId);
    case 'disabled': return t('实例 {0} 已存在，请在 T3 Code 的 Providers 中启用它。', result.instanceId);
    case 'acp_off': return t('请先启用 ACP 接入。');
    case 'missing': return t('未找到 T3 Code 用户目录。请先在本机打开一次 T3 Code，再重试。');
    case 'conflict': return t('已有其他实例使用 pi-n，未覆盖。手动接入时请换一个实例 ID。');
    case 'invalid': return t('无法安全合并 T3 Code 的 settings.json，请检查文件或手动接入。');
    case 'changed': return t('T3 Code 设置正在变更，请稍后重试。');
    default: return t('无法写入 T3 Code 设置，请检查文件权限或手动接入。');
  }
}

function T3Setup({ disabled }: { disabled: boolean }) {
  const [adding, setAdding] = useState(false);
  const [result, setResult] = useState<T3SetupResult>();
  const success = result?.status === 'added' || result?.status === 'exists';
  const add = async () => {
    if (disabled || adding) return;
    setAdding(true);
    try { setResult(await addToT3()); }
    catch { setResult({ status: 'failed' }); }
    finally { setAdding(false); }
  };
  return <div className="settings-toggle-row acp-setup">
    <span><strong>T3 Code</strong>
      <small aria-live="polite">{result ? setupMessage(result) : t('只向本机 T3 Code 添加 Piⁿ，保留已有配置。不会安装或启动 T3 Code。')}</small>
    </span>
    {success ? <div className="acp-configured"><Check size={14} />{t('已配置')}</div> :
      <button type="button" className="primary" disabled={disabled || adding} aria-busy={adding} onClick={() => void add()}>
        {t('添加到 T3 Code')}
      </button>}
  </div>;
}

export function AcpIntegrationSettings({ disabled }: { disabled: boolean }) {
  const section = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  const [view, setView] = useState<AcpView>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const queued = useRef<Partial<AcpSettings> | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [readError, setReadError] = useState('');
  const [copied, setCopied] = useState('');
  const enabled = view?.settings?.enabled;
  const locked = disabled || enabled === undefined;
  const instanceId = 'pi-n';
  const provider = view?.config?.providerInstances?.[instanceId];

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(section.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible || saving) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      if (document.hidden) return;
      try {
        const result = await readAcpSettings(controller.signal);
        if (controller.signal.aborted || queued.current) return;
        setView(result);
        setReadError('');
        if (result?.settings?.enabled) timer = setTimeout(load, 5000);
      } catch (reason) {
        if (!controller.signal.aborted) setReadError(String(reason));
      } finally {
        if (!controller.signal.aborted) setRefreshing(false);
      }
    };
    const onVisibility = () => { if (!document.hidden) setRefresh(n => n + 1); };
    document.addEventListener('visibilitychange', onVisibility);
    void load();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      controller.abort(); clearTimeout(timer);
    };
  }, [visible, saving, refresh]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(''), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  const change = async (patch: Partial<AcpSettings>) => {
    if (!view || locked) return;
    setError('');
    setView(current => current && { ...current, settings: { ...current.settings, ...patch } });
    // Keep controls interactive. Serialize writes and merge edits made while
    // saving so an earlier response can't flash an old value back into view.
    if (queued.current) {
      Object.assign(queued.current, patch);
      return;
    }
    setSaving(true);
    let confirmed = view;
    let next = patch;
    do {
      queued.current = {};
      try { confirmed = await changeAcpSettings(next); }
      catch (reason) { setError(String(reason)); }
      next = queued.current;
    } while (Object.keys(next).length);
    queued.current = null;
    setView(confirmed);
    setSaving(false);
  };
  const copy = async (id: string, value: string) => {
    if (await copyTextToClipboard(value)) setCopied(id);
    else setError(t('复制失败，请检查剪贴板权限。'));
  };
  const field = (label: string, value: string, swatch = false) => (
    <div className="acp-command" key={label}>
      <span>{label}</span>
      <code>{swatch && <span className="acp-swatch" aria-hidden="true" style={{ backgroundColor: value }} />}{value}</code>
      <button className="icon-button" type="button" aria-label={t('复制{0}', label)} title={t('复制{0}', label)} onClick={() => void copy(label, value)}>
        {copied === label ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </div>
  );
  return <section ref={section} className="settings-card acp-settings" aria-labelledby="integrations-settings-title">
    <div className="settings-card-title">
      <Plug size={16} /><h4 id="integrations-settings-title">{t('集成')}</h4>
      <span className="settings-scope-badge">{t('全局')}</span>
      <SettingsRefreshButton label={t('刷新 ACP 状态')} busy={refreshing} disabled={disabled}
        onRefresh={() => { setError(''); setRefreshing(true); setRefresh(n => n + 1); }} />
    </div>
    <div className="settings-group-surface" aria-busy={saving}>
      <label className="settings-toggle-row">
        <span><strong>{t('启用 ACP 接入')}</strong></span>
        <input type="checkbox" aria-label={t('启用 ACP 接入')} checked={enabled ?? false} disabled={locked}
          onChange={e => void change({ enabled: e.target.checked })} />
      </label>
      <SettingsReveal>{enabled && view && <>
        <T3Setup disabled={disabled} />
        <div className="settings-toggle-row settings-select-row">
          <span><strong>{t('空闲后释放进程')}</strong><small>{t('Direct 越早释放进程越省内存，但下次发消息时可能稍慢。对话记录会保留。Compile 固定在每轮结束后释放。')}</small></span>
          <SettingsSelect label={t('空闲后释放进程')} disabled={locked} value={String(view.settings.idleMinutes)}
            options={[0, 1, 5, 10, 15, 30].map(n => ({ value: String(n), label: n ? t('{0} 分钟', n) : t('每轮结束后') }))}
            onChange={value => void change({ idleMinutes: Number(value) })} />
        </div>
        <div className="settings-toggle-row settings-select-row">
          <span><strong>{t('最大并发会话数')}</strong><small>{t('仅限制 ACP。优先释放空闲进程，不中断运行中的任务。')}</small></span>
          <SettingsSelect label={t('最大并发会话数')} disabled={locked} value={String(view.settings.maxWorkers)}
            options={[1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ value: String(n), label: String(n) }))}
            onChange={value => void change({ maxWorkers: Number(value) })} />
        </div>
      </>}</SettingsReveal>
    </div>
    <SettingsReveal>{enabled && provider && view && <>
      <p className="section-desc acp-usage">{t('{0} 个连接 · {1} 个执行进程 · {2} 个运行中 · 约 {3} MiB RSS',
        view.stats.connections, view.stats.workers, view.stats.busy, Math.round(view.stats.rss / 1048576))}</p>
      <details className="acp-details">
        <summary>{t('手动接入 T3 Code 或其他 ACP 客户端')}</summary>
        <p className="section-desc acp-note">{provider.config.commandArgs.length
          ? t('Executable 只填第一行的路径，不要粘贴 JSON。点击 Add argument 逐行添加参数，不加引号。每项填完按 Tab，等保存后再填下一项。')
          : t('在 Local ACP command 中，只需把下方路径填入 Executable。Arguments 留空。')}</p>
        <div className="settings-group-surface">
          {field(t('可执行文件'), provider.config.commandPath)}
          {provider.config.commandArgs.map((value, i) => field(t('参数 {0}', i + 1), value))}
        </div>
        <p className="section-desc acp-note">{t('新建时在 Identity 页手动填写实例 ID，替换 T3 自动生成的值。已有对话建议保留原 ID。')}</p>
        <div className="settings-group-surface">
          {field(t('显示名称'), provider.displayName)}
          {field(t('实例 ID'), instanceId)}
          {field(t('重点色'), provider.accentColor, true)}
        </div>
      </details>
      <details className="acp-details">
        <summary>{view.settings.trustProject ? t('高级设置（已信任项目配置）') : t('高级设置')}</summary>
        <label className="settings-toggle-row">
          <span><strong>{t('信任 ACP 项目配置')}</strong>
            <small>{t('允许所有 ACP 项目加载本地扩展和 MCP 服务，可能执行本机代码。仅在所有项目都可信时开启。')}</small></span>
          <input type="checkbox" aria-label={t('信任 ACP 项目配置')} disabled={locked} checked={view.settings.trustProject}
            onChange={e => void change({ trustProject: e.target.checked })} />
        </label>
        <h5 className="settings-ui-group-title">T3 Code · settings.json</h5>
        <p className="section-desc acp-note">{t('退出 T3 Code 后，将 pi-n 条目合并到 providerInstances 中。请勿覆盖已有配置。')}</p>
        <button className="secondary" type="button" onClick={() => void copy('config', JSON.stringify(view.config, null, 2))}>
          {copied === 'config' ? <Check size={14} /> : <Copy size={14} />}{copied === 'config' ? t('已复制') : t('复制 settings.json 片段')}
        </button>
      </details>
    </>}</SettingsReveal>
    {error && <p role="alert" className="settings-language-error">{localizeError(error)}</p>}
    {readError && <p role="alert" className="settings-language-error">{localizeError(readError)}</p>}
    <A2aSettings disabled={disabled} visible={visible} />
  </section>;
}
