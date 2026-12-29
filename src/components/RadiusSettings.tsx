import { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { localizeError, t } from '../i18n';
import { useIntegrationSettings } from '../hooks/useIntegrationSettings';
import { radiusSettings, type RadiusView } from '../services/radiusSettings';
import { copyTextToClipboard, openExternalUrl } from '../services/externalLink';
import { isRemoteWorkbench } from '../services/desktopPlatform';
import { SettingsRefreshButton } from './ui/SettingsRefreshButton';

function statusText(status?: RadiusView['status']) {
  switch (status) {
    case 'online': return t('已连接。在另一台设备上打开链接并登录同一账号。');
    case 'connecting': return t('正在连接 Radius…');
    case 'retrying': return t('连接已中断，正在重连…');
    case 'login': return t('等待登录 Radius，登录后自动连接。');
    case 'denied': return t('Radius 拒绝了连接，请检查账号的远程访问权限。');
    case 'failed': return t('无法连接 Radius，请检查网络后重试。');
    case 'build': return t('需要匹配的网页版。请更新应用或运行 npm run build。');
  }
}

export interface RadiusLogin {
  signedIn: boolean;
  start?: () => void;
}

export function RadiusSettings({ disabled, visible, login }: {
  disabled: boolean; visible: boolean; login: RadiusLogin;
}) {
  const local = !isRemoteWorkbench();
  const { view, saving, reading, error, setActionError, change, reload } = useIntegrationSettings(local && visible, radiusSettings);
  const [copied, setCopied] = useState('');
  const url = view?.status === 'online' ? view.url : undefined;
  const signIn = !login.signedIn || view?.status === 'login';
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(''), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const message = statusText(view?.status);
  const copy = async (value: string) => {
    if (!await copyTextToClipboard(value)) return setActionError(t('复制失败，请检查剪贴板权限。'));
    setCopied(value);
  };
  return <div className="settings-group-surface radius-settings">
    <div className="settings-toggle-row">
      <span><strong>{t('Radius 远程访问')}</strong>
        <small>{!local ? t('仅可在本机管理远程访问。') : signIn && !view?.enabled
          ? t('请先使用 Radius 账号登录，API Key 不能用于远程访问。')
          : t('启动时自动连接。当前 Radius 账号可查看所有对话、修改文件和执行命令。')}</small>
        {message && <small role="status">{message}</small>}
      </span>
      {local && <input type="checkbox" aria-label={t('Radius 远程访问')} checked={!!view?.enabled}
        disabled={disabled || saving || !view || (signIn && !view.enabled)}
        onChange={event => void change({ enabled: event.target.checked })} />}
    </div>
    {local && signIn && <div className="radius-login">
      <button type="button" className="secondary" disabled={disabled || !login.start || saving}
        onClick={login.start}>{t('登录 Radius')}</button>
    </div>}
    {url && <div className="acp-command">
      <code title={url}>{url}</code>
      <button type="button" className="icon-button" aria-label={t('复制链接')} title={t('复制链接')} onClick={() => void copy(url)}>
        {copied === url ? <Check size={14} /> : <Copy size={14} />}
      </button>
      <button type="button" className="icon-button" aria-label={t('在 Radius 中打开')} title={t('在 Radius 中打开')}
        onClick={() => void openExternalUrl(url)}><ExternalLink size={14} /></button>
    </div>}
    {error && <p className="settings-language-error a2a-error" role="alert">{localizeError(error)}
      <SettingsRefreshButton label={t('刷新 Radius 状态')} busy={reading} disabled={saving} onRefresh={reload} />
    </p>}
  </div>;
}
