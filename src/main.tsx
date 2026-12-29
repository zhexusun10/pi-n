import ReactDOM from "react-dom/client";
import App from "./App";
import { installRadiusShell } from "./services/radiusShell";
import { locale } from "./i18n";
import { applyAccentColor, currentAccentColor, currentCustomAccentHex, currentCustomAccentSecondaryHex } from "./services/displayPreferences";
import { installDesktopExternalLinkHandler } from "./services/externalLink";
import { installDesktopContextMenuGuard } from "./services/contextMenuGuard";
import { installDesktopDrop } from "./services/desktopDrop";
import { installWindowFileDropGuard } from "./utils/fileDrop";
import "@xyflow/react/dist/style.css";
import "katex/dist/katex.min.css";
import "./tailwind.css";
import "./tokens.css";
// Preserve cascade order while keeping feature styles in separate files.
import "./styles.css";
import "./styles-workbench.css";
import "./styles-planning.css";
// A failed Vite CSS preload stays marked as seen even after a JS retry.
// Keep optional dialogs styled on every attempt, as for the terminal dock.
import "./components/ExtensionSettings.css";
import "./components/modals/search-modal.css";
import "./components/ambient-hook/ambient-hook.css";
import "./components/ambient-hook/ambient-hook-manager.css";

installRadiusShell();
document.documentElement.lang = locale;
applyAccentColor(currentAccentColor(), currentCustomAccentHex(), currentCustomAccentSecondaryHex());
installDesktopExternalLinkHandler();
installDesktopContextMenuGuard();
installWindowFileDropGuard();
void installDesktopDrop().catch(error => console.warn("Desktop drag and drop unavailable", error));
ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
