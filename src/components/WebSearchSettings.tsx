import { useEffect, useState } from 'react';
import { ExtensionConfigDialog } from './ExtensionConfigDialog';
import { SettingsSelect } from './ui/SettingsSelect';
import { t, localizeError } from '../i18n';
import { piExtensions } from '../services/piExtensions';
import { configureSearch, readSearchSettings, type SearchChange, type SearchProvider,
  type SearchProviderId, type WebSearchSettings } from '../services/webSearchSettings';

// Pi's CLI can still supply distinct preferences. Preserve those until the
// user makes a selection, including when they only edit a key or consent.
const existingRoutes = '__existing_routes__';

function selectedProvider(settings: WebSearchSettings) {
  const { locked, search, fetch } = settings;
  if (settings.blocked) return existingRoutes;
  if (locked) return locked === search || locked === fetch ? locked : '';
  return search === fetch ? search || '' : existingRoutes;
}

export function preferredProviderLabel(settings: WebSearchSettings) {
  if (settings.blocked) return t('服务商不可用或设置冲突');
  const selected = selectedProvider(settings);
  if (selected === existingRoutes) return t('沿用已有的搜索与抓取设置');
  return settings.providers.find(p => p.id === selected)?.name || selected || t('自动');
}

const keySource = (source: SearchProvider['source']) => {
  switch (source) {
    case 'local': return t('本地 Key');
    case 'global': return t('全局 Pi Key');
    case 'environment': return t('环境变量');
    default: return t('未配置 Key');
  }
};

export function SearchSettingsDialog({ onClose, extensionEnabled }: { onClose: () => void; extensionEnabled: boolean }) {
  const [settings, setSettings] = useState<WebSearchSettings | null>(null);
  const [pending, setPending] = useState<Exclude<SearchChange, { action: 'save_key' }> | { action: 'save_key' } | null>(null);
  const busy = pending !== null;
  const [error, setError] = useState('');
  const [reading, setReading] = useState(true);
  const [editing, setEditing] = useState<SearchProviderId | null>(null);
  const [removing, setRemoving] = useState<SearchProviderId | null>(null);
  const [key, setKey] = useState('');
  useEffect(() => {
    if (!reading) return;
    const abort = new AbortController();
    readSearchSettings(abort.signal).then(value => {
      if (abort.signal.aborted) return;
      setError('');
      setSettings(value);
      piExtensions.rememberSearchSettings(value);
    }).catch(err => { if (!abort.signal.aborted) setError(String(err)); })
      .finally(() => { if (!abort.signal.aborted) setReading(false); });
    return () => abort.abort();
  }, [reading]);
  const edit = (id: SearchProviderId | null) => { setKey(''); setRemoving(null); setEditing(id); };
  const save = async (change: SearchChange) => {
    setPending(change.action === 'save_key' ? { action: 'save_key' } : change);
    setError('');
    try {
      const value = await configureSearch(change);
      setSettings(value);
      piExtensions.rememberSearchSettings(value);
      if (change.action === 'save_key' || change.action === 'remove_key') edit(null);
    } catch (err) { setError(String(err)); }
    finally { setPending(null); }
  };
  const selected = pending?.action === 'preferred_provider' ? pending.value || '' : settings && selectedProvider(settings);
  const options = settings?.providers.filter(p => p.selectable) ?? [];
  return <ExtensionConfigDialog title={t('Web Search 配置')} enabled={extensionEnabled} busy={busy} reading={reading} onClose={onClose}>
    {error && <p role="alert" className="settings-language-error">{localizeError(error)}{' '}
      <button type="button" className="secondary" disabled={reading} aria-busy={reading} onClick={() => setReading(true)}>{t('重新读取')}</button></p>}
    {settings && <fieldset disabled={busy || reading}>
      <section className={selected === existingRoutes ? 'web-search-preference has-custom-route' : 'web-search-preference'}>
        <label htmlFor="web-search-provider">{t('首选服务商')}</label>
        <SettingsSelect id="web-search-provider" label={t('首选服务商')} value={selected ?? ''} disabled={busy || reading}
          options={[
            { value: '', label: t('自动') },
            ...(selected && !options.some(p => p.id === selected)
              ? [{ value: selected, label: preferredProviderLabel(settings), disabled: true }] : []),
            ...options.map(p => ({ value: p.id, label: p.name })),
          ]}
          onChange={value => void save({ action: 'preferred_provider', value: options.find(p => p.id === value)?.id ?? null })} />
        <p role={settings.blocked ? 'alert' : undefined}>{settings.blocked ? t('搜索和抓取已暂停。请恢复服务、重新选择服务商或选择「自动」。')
          : settings.locked ? t('{0} 独占搜索和抓取，失败时不会切换服务商。',
            settings.providers.find(p => p.id === settings.locked)?.name ?? settings.locked)
          : t('搜索和抓取共用此设置。')}</p>
      </section>
      <section>
        <div className="web-search-heading">
          <h4>{t('独立搜索服务')}</h4>
          <span>{t('{0} / {1} 可用', settings.providers.filter(p => p.available).length, settings.providers.length)}</span>
        </div>
        <p>{t('保存 Key 即启用。「自动」按列表顺序选择可用服务。')}</p>
        <ul className="web-search-services">{settings.providers.map(p => <li key={p.id} data-provider={p.id}>
          <div className="web-search-provider">
            <div>
              <strong>{p.name}</strong>
              <small>
                <span>{p.public ? t('公共端点') : keySource(p.source)}</span>
                {p.source && !p.enabled && ' · ' + t('已停用')} · {p.fetch ? t('搜索与抓取') : t('仅搜索')}
              </small>
            </div>
            {editing !== p.id && removing !== p.id && <>
              <button type="button" className="secondary" onClick={() => edit(p.id)}>
                {p.source === 'local' ? t('替换 Key') : t('填写 Key')}
              </button>
              {p.source === 'local' && <button type="button" className="secondary web-search-remove"
                aria-label={t('移除 {0} 的本地 Key', p.name)} title={t('移除 {0} 的本地 Key', p.name)}
                onClick={() => { edit(null); setRemoving(p.id); }}>{t('移除')}</button>}
            </>}
          </div>
          {editing === p.id && <form className="web-search-editor" onSubmit={e => { e.preventDefault(); if (key.trim()) void save({ action: 'save_key', provider: p.id, value: key }); }}>
            <input type="password" aria-label={p.name + ' API Key'} placeholder={p.name + ' API Key'} value={key} onChange={e => setKey(e.target.value)}
              maxLength={8192} autoComplete="new-password" autoFocus spellCheck={false}/>
            <button className="secondary" type="button" onClick={() => edit(null)}>{t('取消')}</button>
            <button className="primary" type="submit" disabled={!key.trim()}>{t('保存')}</button>
          </form>}
          {removing === p.id && <div className="web-search-editor"><span>{t('移除 {0} 的本地 Key？', p.name)}</span>
            <button type="button" className="secondary" autoFocus onClick={() => setRemoving(null)}>{t('取消')}</button>
            <button type="button" className="danger-btn" onClick={() => void save({ action: 'remove_key', provider: p.id })}>{t('确认移除')}</button></div>}
          {p.id === 'keenable' && <label className="settings-toggle-row web-search-public">
            <span>
              <strong>{t('允许使用公共端点')}</strong>
              <small id="keenable-public-note">{t('默认免 Key 搜索和抓取。搜索词和网址可能公开，请勿提交敏感内容。')}</small>
              {settings.publicAllowed && !p.public && <small>{t('当前优先使用带 Key 的 API，不使用公共端点。')}</small>}
            </span>
            <input type="checkbox" checked={pending?.action === 'public' ? pending.value : settings.publicAllowed}
              onChange={e => void save({ action: 'public', value: e.target.checked })}
              aria-label={t('允许使用公共端点')} aria-describedby="keenable-public-note"/>
          </label>}
        </li>)}</ul>
      </section>
    </fieldset>}
  </ExtensionConfigDialog>;
}
