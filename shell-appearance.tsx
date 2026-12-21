import { useEffect } from "react";
import { useSettings } from "@get-bb/plugin-sdk/app";
import "./shell-appearance.css";
import "./quiet-space.css";

const SHELL_CLASS = "jb-flow-shell";
const APPEARANCE_EVENT = "jb-flow-shell-appearance";

/** The skins, in settings order. Quiet is the default (flow-settings.ts). */
export const SKINS = ["quiet", "glow", "carbon"] as const;
export type Skin = (typeof SKINS)[number];
const SKIN_CLASS: Record<Skin, string> = { quiet: "jf-quiet", glow: "jf-glow", carbon: "jf-carbon" };
/** The last skin, so a reload starts in it instead of flashing the default. */
const SKIN_KEY = "jb-flow-skin";

export function readSkin(value: unknown): Skin {
  return SKINS.includes(value as Skin) ? (value as Skin) : "quiet";
}

function storedSkin(): Skin {
  try {
    return readSkin(window.localStorage.getItem(SKIN_KEY));
  } catch {
    return "quiet";
  }
}

function storeSkin(skin: Skin) {
  try {
    window.localStorage.setItem(SKIN_KEY, skin);
  } catch {
    // Storage can be unavailable; the setting still applies.
  }
}

/** Keep shell DOM ownership in the content-script lifecycle. No polling or observers. */
export function mountShellAppearance({ signal }: { signal: AbortSignal }) {
  if (signal.aborted) return;
  const root = document.documentElement;
  let enabled = true;
  let skin = storedSkin();
  const apply = () => {
    root.classList.toggle(SHELL_CLASS, enabled);
    for (const each of SKINS) root.classList.toggle(SKIN_CLASS[each], enabled && each === skin);
  };
  apply();
  const update = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    if (typeof detail !== "object" || detail === null) return;
    const next = detail as { enabled?: unknown; skin?: unknown };
    if (typeof next.enabled !== "boolean" || !SKINS.includes(next.skin as Skin)) return;
    enabled = next.enabled;
    skin = next.skin as Skin;
    storeSkin(skin);
    apply();
  };
  window.addEventListener(APPEARANCE_EVENT, update, { signal });
  const cleanup = () => {
    root.classList.remove(SHELL_CLASS);
    for (const each of SKINS) root.classList.remove(SKIN_CLASS[each]);
  };
  signal.addEventListener("abort", cleanup, { once: true });
  return () => {
    cleanup();
    window.removeEventListener(APPEARANCE_EVENT, update);
    signal.removeEventListener("abort", cleanup);
  };
}

/** The public settings hook bridges only the appearance preferences to the script. */
export function ShellAppearancePreference() {
  const { values, isLoading } = useSettings();
  // On by default (flow-settings.ts). The content script adds the classes at mount;
  // this corrects them once the settings have loaded.
  const enabled = values?.polishShell === true;
  const skin = readSkin(values?.skin);
  useEffect(() => {
    if (!isLoading)
      window.dispatchEvent(
        new CustomEvent(APPEARANCE_EVENT, { detail: { enabled, skin } }),
      );
  }, [enabled, skin, isLoading]);
  return null;
}
