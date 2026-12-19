import { readFileSync } from "node:fs";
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

function koiPalette() {
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  const koi = manifest.bb.themes.find((theme: { id: string }) => theme.id === "koi-palace");
  expect(koi?.name).toBe("Koi Palace");
  return readFileSync(koi.css, "utf8");
}

it("keeps Koi Palace decoration behind Glow and accessibility preferences", () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(koiPalette());
  const media = Array.from(sheet.cssRules).filter((rule) => rule instanceof CSSMediaRule);
  // WebKit can evaluate both an unsupported feature and its negation as
  // false. Test reduced transparency only as a positive, separate opt-out.
  const reduced = media.find((rule) => rule.conditionText === "(prefers-reduced-transparency: reduce)");
  const art = media.filter((rule) => rule !== reduced);
  expect(art.length).toBeGreaterThan(0);
  expect(reduced).toBeDefined();
  for (const rule of Array.from(sheet.cssRules)) {
    if (rule instanceof CSSStyleRule) {
      // Only the palette variables may survive turning polish off.
      for (const name of Array.from(rule.style)) expect(name).toMatch(/^--/);
    } else {
      expect(rule).toBeInstanceOf(CSSMediaRule);
    }
  }
  for (const group of media) {
    if (group !== reduced) {
      expect(group.conditionText).toContain("forced-colors: none");
      expect(group.conditionText).toContain("prefers-contrast: no-preference");
      expect(group.conditionText).not.toContain("prefers-reduced-transparency");
    }
    for (const rule of Array.from(group.cssRules)) {
      if (rule instanceof CSSKeyframesRule) {
        expect(group.conditionText).toContain("prefers-reduced-motion: no-preference");
        expect(rule.name).toMatch(/^jf-koi-/);
        for (const frame of Array.from(rule.cssRules)) {
          for (const name of Array.from((frame as CSSKeyframeRule).style)) {
            expect(name).toMatch(/^background-position-[xy]$/);
          }
        }
        continue;
      }
      expect(rule).toBeInstanceOf(CSSStyleRule);
      const { style } = rule as CSSStyleRule;
      const motion = style.animation || style.getPropertyValue("--koi-breeze");
      if (motion) {
        if (style.animation) expect((rule as CSSStyleRule).selectorText).toMatch(/::(before|after)$/);
        expect(group.conditionText).toContain("prefers-reduced-motion: no-preference");
        expect(motion).not.toContain("infinite");
      }
      expect((rule as CSSStyleRule).selectorText).toMatch(/^html\.jb-flow-shell\.jf-glow\b/);
    }
  }
  const overrides = Array.from(reduced!.cssRules, (rule) => (rule as CSSStyleRule).style);
  for (const [, name] of koiPalette().matchAll(/(--koi-[\w-]+): url\(/g)) {
    expect(overrides.some((style) => style.getPropertyValue(name) === "none"), name).toBe(true);
  }
  expect(overrides.some((style) => style.getPropertyValue("--koi-art-content") === "none")).toBe(true);
});

it("shows the palace on the reply composer even without a sidebar or home page", () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(koiPalette());
  const root = document.createElement("html");
  root.className = "jb-flow-shell jf-glow";
  root.innerHTML = '<body><div data-thread-window><form data-promptbox data-promptbox-compact></form></div></body>';
  const composer = root.querySelector("form")!;
  const paintings = Array.from(sheet.cssRules)
    .filter((rule) => rule instanceof CSSMediaRule)
    .flatMap((group) => Array.from(group.cssRules))
    .filter((rule) => rule instanceof CSSStyleRule && rule.style.cssText.includes("var(--koi-palace)"));
  expect(paintings.some((rule) => {
    const selector = (rule as CSSStyleRule).selectorText;
    return selector.endsWith("::before") && composer.matches(selector.slice(0, -"::before".length));
  })).toBe(true);
});

it("prioritizes a working turn over an open panel in the same composer", () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(koiPalette());
  const rules = Array.from(sheet.cssRules)
    .filter((rule) => rule instanceof CSSMediaRule)
    .flatMap((group) => Array.from(group.cssRules))
    .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && !!rule.style.animation);
  const pane = `
    <div data-app-composer>
      <button class="jf-thread-control-toggle" aria-expanded="false"></button>
      <section class="jf-live-card" data-active="false"></section>
      <form data-promptbox></form>
    </div>`;
  const root = document.createElement("html");
  root.className = "jb-flow-shell jf-glow";
  root.innerHTML = `<body><div data-thread-window>${pane}${pane}</div></body>`;
  const [first, second] = Array.from(root.querySelectorAll("form"));
  const monitor = root.querySelector(".jf-live-card")!;
  const toggle = root.querySelector("button")!;
  const effect = (element: Element, pseudo = "::before") =>
    rules.filter(({ selectorText }) =>
      selectorText.endsWith(pseudo) && element.matches(selectorText.slice(0, -pseudo.length)),
    ).at(-1)?.style.animation;
  expect(effect(first)).toContain("jf-koi-fireworks");
  expect(effect(toggle, "::after")).toBeUndefined();
  toggle.setAttribute("aria-expanded", "true");
  expect(effect(toggle, "::after")).toContain("jf-koi-spark");
  expect(effect(first)).toContain("jf-koi-crossing");
  expect(effect(second)).toContain("jf-koi-fireworks");
  monitor.setAttribute("data-active", "true");
  expect(effect(first)).toContain("jf-koi-flight");
  expect(effect(second)).toContain("jf-koi-fireworks");
  monitor.setAttribute("data-active", "false");
  expect(effect(first)).toContain("jf-koi-crossing");
  toggle.setAttribute("aria-expanded", "false");
  expect(effect(first)).toContain("jf-koi-fireworks");
  root.className = "jb-flow-shell jf-quiet";
  expect(effect(first)).toBeUndefined();
});

it("ships standalone Koi Palace artwork with valid SVG references", () => {
  const images = Array.from(koiPalette().matchAll(/url\("data:image\/svg\+xml,([^"]+)"\)/g));
  expect(images.length).toBeGreaterThan(0);
  for (const [, data] of images) {
    const source = decodeURIComponent(data.replace(/\\\r?\n/g, ""));
    const svg = new DOMParser().parseFromString(source, "image/svg+xml");
    expect(svg.documentElement.localName).toBe("svg");
    for (const [, id] of source.matchAll(/url\(#([^)]+)\)/g)) {
      expect(svg.getElementById(id), id).not.toBeNull();
    }
    for (const use of Array.from(svg.querySelectorAll("use"))) {
      const href = use.getAttribute("href")!;
      expect(href).toMatch(/^#/);
      expect(svg.getElementById(href.slice(1))).not.toBeNull();
    }
  }
});
