import { useId } from "react";
import { t } from "../../i18n";
import { CopyButton } from "../ui/CopyButton";
import { PiBrandMark } from "../ui/PiBrandMark";
import { ConfirmSurface } from "./ConfirmSurface";
import "./upgrade-notice.css";

export default function UpgradeNotice({ path, onClose }: { path: string; onClose: () => void }) {
  const titleId = useId();
  const descriptionId = useId();
  return (
    <ConfirmSurface className="upgrade-notice" titleId={titleId} descriptionId={descriptionId} onClose={onClose}>
      <h2 id={titleId}>
        <PiBrandMark monochrome width={27} height={22} />
        {t("欢迎使用 Piⁿ 3.0")}
      </h2>
      <div id={descriptionId} className="upgrade-description">
        <p>{t("为了更可靠地保存你的对话和任务进度，Piⁿ 3.0 改用了新的存储格式。")}</p>
        <p>{t("之前的对话和运行记录都还在本地，只是不会出现在新版里。")}</p>
        <p>{t("部分设置恢复了默认值，但你不用重新登录。")}</p>
      </div>
      <div className="upgrade-folder">
        <div>
          <span>{t("旧版数据保存在这里")}</span>
          <code dir="ltr">{path}</code>
        </div>
        <CopyButton label={t("复制路径")} value={path} />
      </div>
      <div className="confirm-actions">
        <button type="button" className="primary-btn" onClick={onClose}>{t("知道了")}</button>
      </div>
    </ConfirmSurface>
  );
}
