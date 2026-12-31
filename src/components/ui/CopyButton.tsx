import { useEffect, useState } from 'react';
import { AlertCircle, Check, Copy } from 'lucide-react';
import { t } from '../../i18n';
import { copyTextToClipboard } from '../../services/externalLink';

export function CopyButton({ label, value, tabIndex }: { label: string; value: string; tabIndex?: number }) {
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    if (copied === undefined) return;
    const timer = setTimeout(() => setCopied(undefined), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const status = copied === undefined ? label : copied ? t('已复制') : t('复制失败，请检查剪贴板权限。');
  const Icon = copied === undefined ? Copy : copied ? Check : AlertCircle;
  return <button type="button" className="icon-button" tabIndex={tabIndex} aria-label={status} title={status}
    onClick={async () => setCopied(await copyTextToClipboard(value))}>
    <Icon size={14} aria-hidden="true" />
  </button>;
}
