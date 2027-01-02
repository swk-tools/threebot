import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { I18nProvider } from "./i18n";
import "./threebot.css";
import "./styles/theme-grokbot.css";
import { applyCorners } from "./lib/corners";
import { keepFullscreen } from "./lib/fullscreen";
import { trackAppViewport } from "./lib/appViewport";
import { installHtmlRenderLinkGuard } from "./lib/htmlRenderLinkGuard";
import { installNativeMenuEvents } from "./lib/nativeMenu";
import { installNativeAndroidShare } from "./lib/nativeShare";
import { ensurePushSubscription, startPushPresence } from "./lib/push";
import { initBrowserEmbed } from "./lib/browserEmbed";
import { checkShellVersion } from "./lib/staleShell";
import { openAppLink, openDialog, openSettingsPane, useApp, watchedView } from "./store";

// Embed v3: detect the extension panel first; inside it we keep the SW registration
// (offline shell) but skip push subscription and presence (see the SW block below).
const browserEmbedReady = initBrowserEmbed();

// Pairing approval can start logged-out: the boot navigation would rewrite
// ?pair-browser=1#ext=… away before the dialog (mounted post-login) can read it.
// Stash the hash once at boot; BrowserPairDialog falls back to it.
try {
  if (new URLSearchParams(window.location.search).get("pair-browser") === "1" && window.location.hash) {
    sessionStorage.setItem("tb-pair-browser-hash", window.location.hash);
  }
} catch { /* storage unavailable: dialog reads the live URL as before */ }

applyCorners();
trackAppViewport();
installHtmlRenderLinkGuard(window);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
);
keepFullscreen();
// The native Mac menu opens Settings (Cmd+,) and its Remote access pane.
installNativeMenuEvents({ openSettings: () => openDialog("settings"), openSettingsPane });
installNativeAndroidShare({ store: useApp, open: openDialog });

if ("serviceWorker" in navigator && window.isSecureContext && !import.meta.env.DEV) {
  let controller = navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    const next = navigator.serviceWorker.controller;
    // An older worker may take over on rollback without reloading this document.
    if (controller && next && controller !== next) window.setTimeout(() => window.location.reload(), 1500);
    controller = next;
  });
  // Android resumes installed apps without a new page load, so check on every return: the worker
  // for a new build, and the gateway's version against the one this page loaded with.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    void navigator.serviceWorker.getRegistration().then((registration) => registration?.update()).catch(() => {});
    void checkShellVersion();
  });
  void checkShellVersion();
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL, updateViaCache: "none" })
      .then(async () => { if (!(await browserEmbedReady)) void ensurePushSubscription(); })
      .catch(() => {});
  });
  void browserEmbedReady.then((embed) => { if (!embed) startPushPresence(watchedView, (listener) => useApp.subscribe(listener)); });
  // A notification clicked while this window is open: the worker asks it to go there in place.
  navigator.serviceWorker.addEventListener("message", (event) => {
    const message: unknown = event.data;
    if (typeof message !== "object" || message === null || !("type" in message) || message.type !== "threebot:open-link" || !("url" in message) || typeof message.url !== "string") return;
    event.ports[0]?.postMessage(openAppLink(message.url));
  });
}
