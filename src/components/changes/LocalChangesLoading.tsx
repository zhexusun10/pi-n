import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { t } from "../../i18n";

/** Fast reads finish without painting a spinner, even on a cold checkout. */
export function LocalChangesLoading({ size }: { size: number }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 200);
    return () => clearTimeout(timer);
  }, []);
  return slow ? <Loader2 size={size} className="spin" aria-label={t("正在读取文件变更…")} /> : null;
}
