import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AnimatePresence } from 'motion/react';
import { Puzzle, Plus, Trash2, LockKeyhole } from 'lucide-react';
import { SettingsRefreshButton } from './ui/SettingsRefreshButton';
import { t, localizeError } from '../i18n';
import { bundledDescriptions, FAST_ID, WEB_SEARCH_ID, piExtensions, type PiExtension, type ExtensionOptions } from '../services/piExtensions';
import { SearchSettingsDialog, preferredProviderLabel } from './WebSearchSettings';
import { ExtensionConfigDialog } from './ExtensionConfigDialog';
import './ExtensionSettings.css';

export function ExtensionItem({ extension, disabled, onToggle, statusNote, error, onRetry, onConfigure }: {
  extension: PiExtension; disabled: boolean; onToggle: (extension: PiExtension, enabled: boolean) => void; statusNote?: string;
  error?: string; onRetry?: () => void; onConfigure?: () => void;
}) {
  const summary = bundledDescriptions.get(extension.id);
  const description = extension.bundled
    ? `${extension.source}${summary ? ` · ${t(summary)}` : ''}`
    : `${extension.source} · ${extension.path}`;
  return <li className="extension-settings-row">
    <div>
      <strong>{extension.name}</strong>
      <code>{description}</code>
      {statusNote && <p role="status" className="extension-settings-status-note">{statusNote}</p>}
      {error && <p role="alert" className="settings-language-error">{localizeError(error)}{' '}
        {onRetry && <button className="secondary" type="button" disabled={disabled} onClick={onRetry}>{t('重试')}</button>}
      </p>}
    </div>
    {onConfigure && <button type="button" className="secondary" disabled={disabled} onClick={onConfigure}
      aria-haspopup="dialog" aria-label={extension.id === FAST_ID ? t('配置 Fast') : t('配置 Web Search')}>{t('配置')}</button>}
    {extension.required ? <span className="extension-settings-required" role="img" aria-label={t('始终启用，不可移除')}>
      <LockKeyhole size={14} aria-hidden="true" />
    </span> : <button type="button" className="secondary" disabled={disabled} onClick={() => onToggle(extension, !extension.enabled)}
      aria-label={t('{0}扩展 {1}', extension.enabled ? t('移除') : t('添加'), extension.name)}>
      {extension.enabled ? <Trash2 size={14} /> : <Plus size={14} />}{extension.enabled ? t('移除') : t('添加')}
    </button>}
  </li>;
}

export function ExtensionSettings({ disabled = false }: { disabled?: boolean }) {
  const { catalog, changes } = useSyncExternalStore(piExtensions.subscribeSettings, piExtensions.getSettingsSnapshot, piExtensions.getSettingsSnapshot);
  const [refreshing, setRefreshing] = useState(true);
  const [error, setError] = useState('');
  const [configuring, setConfiguring] = useState<string | null>(null);
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await piExtensions.catalog(true);
      if (mounted.current) setError('');
    }
    catch (err) { if (mounted.current) setError(String(err)); }
    finally { if (mounted.current) setRefreshing(false); }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; };
  }, [refresh]);
  const update = (extension: PiExtension, enabled: boolean, options?: ExtensionOptions) => {
    const current = piExtensions.getSettingsSnapshot();
    const row = current.catalog?.extensions.find(item => item.id === extension.id);
    const change = current.changes.get(extension.id);
    if (disabled || !row || row.required || row.enabled !== extension.enabled || row.fastScope !== extension.fastScope || (change && !change.error)) return;
    // The shared Settings snapshot publishes both the preview and any row error.
    void piExtensions.setEnabled(row.id, enabled, options).catch(() => {});
  };
  const extensions = catalog?.extensions.map(extension => {
    const change = changes.get(extension.id);
    return change && !change.error ? { ...extension, enabled: change.enabled, fastScope: change.fastScope ?? extension.fastScope } : extension;
  }) ?? [];
  const fast = extensions.find(extension => extension.id === FAST_ID);
  const fastChange = changes.get(FAST_ID);
  const savingFast = !!fastChange && !fastChange.error;
  const list = (enabled: boolean) => extensions.filter(extension => extension.enabled === enabled).map(extension => {
    const change = changes.get(extension.id);
    const saving = !!change && !change.error;
    const configurable = extension.id === WEB_SEARCH_ID || extension.id === FAST_ID;
    let statusNote;
    if (!saving && extension.id === WEB_SEARCH_ID && enabled && catalog?.searchSettings) {
      statusNote = t('首选服务商 · {0}', preferredProviderLabel(catalog.searchSettings));
    } else if (extension.id === FAST_ID) {
      if (enabled) statusNote = t('挂载范围 · {0}', extension.fastScope === 'global' ? t('全局') : t('会话级'));
      else if (!saving && extension.fastScope === 'global') statusNote = t('添加后默认开启 Fast');
    }
    return <ExtensionItem
      key={extension.id} extension={extension} disabled={saving || disabled} onToggle={update}
      error={change?.error}
      onRetry={change?.retryable && (change.enabled !== extension.enabled || change.fastScope !== extension.fastScope)
        ? () => update(extension, change.enabled, change) : undefined}
      onConfigure={configurable ? () => setConfiguring(extension.id) : undefined}
      statusNote={statusNote}
    />;
  });
  return <section className="settings-card extension-settings" aria-labelledby="extension-settings-title">
    <div className="settings-card-title">
      <Puzzle size={16} /><h4 id="extension-settings-title">{t('Pi 全局扩展')}</h4>
      <SettingsRefreshButton label={t('刷新扩展')} busy={refreshing} disabled={disabled} onRefresh={refresh} />
    </div>
    <p className="section-desc">{t('按需启用内置与全局扩展，增强 Agent 能力；移除仅在 Pi^n 中停用，不会卸载原扩展。')}</p>
    {error && <p role="alert" className="settings-language-error">{localizeError(error)}</p>}
    {catalog && <>
      <h5>{t('已启用')}</h5>
      <ul>{list(true)}</ul>
      {!extensions.some(extension => extension.enabled) && <p className="section-desc">{t('暂无已启用的扩展')}</p>}
      <h5>{t('待选扩展')}</h5>
      <ul>{list(false)}</ul>
      {!extensions.some(extension => !extension.enabled) && <p className="section-desc">{t('暂无待选扩展')}</p>}
    </>}
    <AnimatePresence>
      {configuring === WEB_SEARCH_ID && <SearchSettingsDialog key={WEB_SEARCH_ID} onClose={() => setConfiguring(null)}
        extensionEnabled={extensions.some(e => e.id === WEB_SEARCH_ID && e.enabled)}/>}
      {configuring === FAST_ID && fast && <ExtensionConfigDialog key={FAST_ID} title={t('Fast 配置')}
        enabled={fast.enabled} busy={savingFast} onClose={() => setConfiguring(null)}>
        <fieldset className="fast-scope-options" aria-label={t('挂载范围')} disabled={disabled || savingFast}>
          {(['session', 'global'] as const).map(scope => <label key={scope}>
            <input type="radio" name="fast-scope" value={scope} checked={(fast.fastScope ?? 'session') === scope}
              onChange={() => update(fast, fast.enabled, { fastScope: scope })}/>
            <span>{scope === 'session' ? t('会话级') : t('全局')}
              <small>{scope === 'session' ? t('用 /fast 或 /ultra 为当前会话开启加速。')
                : t('新会话默认开启。用 /fast off 关闭当前会话的加速。')}</small>
            </span>
          </label>)}
        </fieldset>
        <div className="fast-scope-notes">
          <p>{t('Compile 主输入框的设置适用于 Planner 和所有节点，Merger 除外。')}</p>
          <p>{t('加速可能额外收费，具体取决于模型和服务商。')}</p>
        </div>
        {fastChange?.error && <p role="alert" className="settings-language-error">{localizeError(fastChange.error)}</p>}
      </ExtensionConfigDialog>}
    </AnimatePresence>
  </section>;
}
