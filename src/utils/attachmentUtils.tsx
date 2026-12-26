import { FileCode, FileText, File } from "lucide-react";
import type { FileAttachment } from "../types";

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let size = bytes / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index++;
  }
  return `${size.toFixed(1)} ${units[index]}`;
}

export function getFileIcon(fileName: string) {
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  const codeExts = [
    "py",
    "ipynb",
    "js",
    "jsx",
    "ts",
    "tsx",
    "json",
    "yaml",
    "yml",
    "sh",
    "bash",
    "zsh",
    "rs",
    "go",
    "cpp",
    "c",
    "h",
    "hpp",
    "java",
    "html",
    "css",
    "scss",
    "sql",
    "xml",
    "toml",
  ];
  if (codeExts.includes(ext)) {
    return <FileCode size={15} className="prompt-box-file-icon-code" />;
  }
  const textExts = ["txt", "md", "csv", "tsv", "log", "pdf", "doc", "docx", "rtf"];
  if (textExts.includes(ext)) {
    return <FileText size={15} className="prompt-box-file-icon-text" />;
  }
  return <File size={15} className="prompt-box-file-icon-generic" />;
}

/**
 * Renders an attachment badge identical in styling to the prompt input box file preview badge.
 */
export function AttachmentCard({ file }: { file: FileAttachment }) {
  return (
    <div className="prompt-box-file-badge chat-bubble-file-badge" title={file.name}>
      <span className="prompt-box-file-icon">
        {getFileIcon(file.name)}
      </span>
      <div className="prompt-box-file-info">
        <span className="prompt-box-file-name" title={file.name}>
          {file.name}
        </span>
        {file.size !== undefined && file.size > 0 ? (
          <span className="prompt-box-file-size">
            {formatFileSize(file.size)}
          </span>
        ) : null}
      </div>
    </div>
  );
}
