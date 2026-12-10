import { afterEach, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { mountShellAppearance } from "./shell-appearance";

const classes = () => {
  const list = document.documentElement.classList;
  return {
    shell: list.contains("jb-flow-shell"),
    quiet: list.contains("jf-quiet"),
    glow: list.contains("jf-glow"),
  };
};

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove("jb-flow-shell", "jf-quiet", "jf-glow");
  window.localStorage.clear();
});

it("applies globally, follows the appearance settings, and cleans up on disable/reload", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const mounted = await mountPluginContentScripts(
    {
      ...app,
      contentScripts: app.contentScripts.filter(
        (script) => script.id === "shell-appearance",
      ),
    },
    { pluginId: "jb-flow", generation: 1 },
  );
  const preference = app.appOverlays.find(
    (overlay) => overlay.id === "shell-appearance-preference",
  )!;
  // Quiet is the default skin.
  expect(classes()).toEqual({ shell: true, quiet: true, glow: false });

  const disabled = renderSlot(
    preference,
    {},
    { settings: { polishShell: false, skin: "glow" } },
  );
  expect(classes()).toEqual({ shell: false, quiet: false, glow: false });
  disabled.lifecycle.unmount();

  const glow = renderSlot(
    preference,
    {},
    { settings: { polishShell: true, skin: "glow" } },
  );
  expect(classes()).toEqual({ shell: true, quiet: false, glow: true });
  glow.lifecycle.unmount();

  const quiet = renderSlot(
    preference,
    {},
    { settings: { polishShell: true, skin: "quiet" } },
  );
  expect(classes()).toEqual({ shell: true, quiet: true, glow: false });
  quiet.lifecycle.unmount();

  await mounted.lifecycle.dispose();
  expect(classes()).toEqual({ shell: false, quiet: false, glow: false });
  window.dispatchEvent(
    new CustomEvent("jb-flow-shell-appearance", {
      detail: { enabled: true, skin: "glow" },
    }),
  );
  expect(classes()).toEqual({ shell: false, quiet: false, glow: false });
});

it("starts a reload in the last skin", () => {
  const first = new AbortController();
  mountShellAppearance({ signal: first.signal });
  window.dispatchEvent(
    new CustomEvent("jb-flow-shell-appearance", {
      detail: { enabled: true, skin: "glow" },
    }),
  );
  first.abort();
  const second = new AbortController();
  mountShellAppearance({ signal: second.signal });
  expect(classes()).toEqual({ shell: true, quiet: false, glow: true });
  second.abort();
});

it("removes shell styling immediately on abort and ignores malformed preferences", () => {
  const controller = new AbortController();
  const dispose = mountShellAppearance({ signal: controller.signal });
  for (const detail of ["false", false, { enabled: false }, { enabled: true, skin: "neon" }]) {
    window.dispatchEvent(new CustomEvent("jb-flow-shell-appearance", { detail }));
  }
  expect(classes()).toEqual({ shell: true, quiet: true, glow: false });
  controller.abort();
  expect(classes()).toEqual({ shell: false, quiet: false, glow: false });
  dispose?.();
  mountShellAppearance({ signal: controller.signal });
  expect(classes()).toEqual({ shell: false, quiet: false, glow: false });
});
