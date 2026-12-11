import { useSyncExternalStore } from "react";
import type { ImportedThemeUiStyle } from "../../../shared/theme-preferences.mts";

function readUiStyle(): ImportedThemeUiStyle {
  if (typeof document === "undefined") return "default";
  return document.documentElement.dataset.uiStyle === "grokbot" ? "grokbot" : "default";
}

function subscribeUiStyle(onStoreChange: () => void): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};
  const observer = typeof MutationObserver === "function"
    ? new MutationObserver(onStoreChange)
    : null;
  observer?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-ui-style"],
  });
  window.addEventListener("threebot:theme-prefs-changed", onStoreChange);
  return () => {
    observer?.disconnect();
    window.removeEventListener("threebot:theme-prefs-changed", onStoreChange);
  };
}

/** Reactive active UI style (`"default"` or `"grokbot"`), matching `html[data-ui-style]`. */
export function useUiStyle(): ImportedThemeUiStyle {
  return useSyncExternalStore(subscribeUiStyle, readUiStyle, () => "default");
}

/** Convenience predicate for Grok Bot 1-to-1 structural UI mode. */
export function useGrokBotUi(): boolean {
  return useUiStyle() === "grokbot";
}
