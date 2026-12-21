import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { DESIGN_COUNT } from "./thread-art";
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
  document.documentElement.classList.remove("jb-flow-shell", "jf-quiet", "jf-glow", "jf-carbon");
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

  const carbon = renderSlot(preference, {}, { settings: { polishShell: true, skin: "carbon" } });
  expect(document.documentElement.classList.contains("jf-carbon")).toBe(true);
  expect(classes()).toEqual({ shell: true, quiet: false, glow: false });
  carbon.lifecycle.unmount();

  const quiet = renderSlot(
    preference,
    {},
    { settings: { polishShell: true, skin: "quiet" } },
  );
  expect(classes()).toEqual({ shell: true, quiet: true, glow: false });
  expect(document.documentElement.classList.contains("jf-carbon")).toBe(false);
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

const illustrated = [
  { id: "koi-palace", name: "Koi Palace", prefix: "jf-koi-", backdrop: "--koi-palace" },
  { id: "christmas", name: "North Pole Express", prefix: "jf-xmas-", backdrop: "--xmas-village" },
];

describe.each(illustrated)("$name", ({ id, name, prefix, backdrop }) => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  const theme = manifest.bb.themes.find((entry: { id: string }) => entry.id === id);
  const css = readFileSync(theme.css, "utf8");

  it("keeps decoration behind Glow and accessibility preferences", () => {
    expect(theme.name).toBe(name);
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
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
          expect(rule.name.startsWith(prefix) || rule.name.startsWith("jf-art-")).toBe(true);
          for (const frame of Array.from(rule.cssRules)) {
            for (const name of Array.from((frame as CSSKeyframeRule).style)) {
              expect(name).toMatch(/^background-position-[xy]$/);
            }
          }
          continue;
        }
        expect(rule).toBeInstanceOf(CSSStyleRule);
        const { style } = rule as CSSStyleRule;
        const motion = style.animation || style.getPropertyValue("--art-focus");
        if (motion) {
          if (style.animation) expect((rule as CSSStyleRule).selectorText).toMatch(/::(before|after)$/);
          expect(group.conditionText).toContain("prefers-reduced-motion: no-preference");
          expect(motion).not.toContain("infinite");
        }
        expect((rule as CSSStyleRule).selectorText).toMatch(/^html\.jb-flow-shell\.jf-glow\b/);
      }
    }
    const overrides = Array.from(reduced!.cssRules, (rule) => (rule as CSSStyleRule).style);
    for (const [, name] of css.matchAll(/(--[\w-]+): url\(/g)) {
      expect(overrides.some((style) => style.getPropertyValue(name) === "none"), name).toBe(true);
    }
    expect(overrides.some((style) => style.getPropertyValue("--art-content") === "none")).toBe(true);
  });

  it("binds every event to finite decorative keyframes", () => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    const rules = Array.from(sheet.cssRules)
      .filter((rule) => rule instanceof CSSMediaRule)
      .flatMap((group) => Array.from(group.cssRules));
    const frames = rules.filter((rule) => rule instanceof CSSKeyframesRule).map((rule) => rule.name);
    const root = rules.find((rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule && !!rule.style.getPropertyValue("--art-rest"),
    )!;
    for (const slot of ["idle", "focus", "open", "running", "highlight"]) {
      const motion = root.style.getPropertyValue("--art-" + slot + "-motion");
      expect(motion, slot).not.toContain("infinite");
      const names = motion.match(/(?<!-)jf-[\w-]+/g) ?? [];
      expect(names.length, slot).toBeGreaterThan(0);
      for (const animation of names) expect(frames).toContain(animation);
    }
    expect(css).not.toContain("infinite");
    expect(rules.some((rule) => rule instanceof CSSStyleRule &&
      rule.selectorText.includes('[contenteditable="true"]:focus') &&
      rule.style.getPropertyValue("--art-focus") === "var(--art-focus-motion)")).toBe(true);
  });

  it("provides eight distinct panoramas, guests, colors and entrances", () => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    const rules = Array.from(sheet.cssRules)
      .filter((rule) => rule instanceof CSSMediaRule)
      .flatMap((group) => Array.from(group.cssRules));
    const root = rules.find((rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule && !!rule.style.getPropertyValue("--art-arrival-0"),
    )!;
    const frames = rules.filter(rule => rule instanceof CSSKeyframesRule).map(rule => rule.name);
    for (const key of ["view", "guest", "tint", "arrival"]) {
      const values = Array.from({ length: DESIGN_COUNT }, (_, i) => root.style.getPropertyValue("--art-" + key + "-" + i));
      expect(values.every(Boolean)).toBe(true);
      expect(new Set(values).size).toBe(DESIGN_COUNT);
      if (key === "arrival") for (const value of values) expect(frames).toContain(value.trim().split(" ")[0]);
    }
  });

  it("shows the landscape on the reply composer even without a sidebar or home page", () => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    const root = document.createElement("html");
    root.className = "jb-flow-shell jf-glow";
    root.innerHTML = '<body><div data-thread-window><form data-promptbox data-promptbox-compact></form></div></body>';
    const composer = root.querySelector("form")!;
    const paintings = Array.from(sheet.cssRules)
      .filter((rule) => rule instanceof CSSMediaRule)
      .flatMap((group) => Array.from(group.cssRules))
      .filter((rule) => rule instanceof CSSStyleRule && rule.style.getPropertyValue("--art-landscape").includes("--art-rest"));
    expect(css.split("--art-rest:")[1].split(";")[0]).toContain("var(" + backdrop + ")");
    expect(paintings.some((rule) => {
      const selector = (rule as CSSStyleRule).selectorText;
      return selector.endsWith("::before") && composer.matches(selector.slice(0, -"::before".length));
    })).toBe(true);
  });

  it("prioritizes a working turn over an open panel in the same composer", () => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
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
    expect(effect(first)).toContain("var(--art-idle-motion)");
    expect(effect(toggle, "::after")).toBeUndefined();
    toggle.setAttribute("aria-expanded", "true");
    expect(effect(toggle, "::after")).toContain("var(--art-highlight-motion)");
    expect(effect(first)).toContain("var(--art-open-motion)");
    expect(effect(second)).toContain("var(--art-idle-motion)");
    monitor.setAttribute("data-active", "true");
    expect(effect(first)).toContain("var(--art-running-motion)");
    expect(effect(second)).toContain("var(--art-idle-motion)");
    monitor.setAttribute("data-active", "false");
    expect(effect(first)).toContain("var(--art-open-motion)");
    toggle.setAttribute("aria-expanded", "false");
    expect(effect(first)).toContain("var(--art-idle-motion)");
    root.className = "jb-flow-shell jf-quiet";
    expect(effect(first)).toBeUndefined();
  });

  it("ships standalone artwork with valid SVG references", () => {
    const images = Array.from(css.matchAll(/url\("data:image\/svg\+xml,([^"]+)"\)/g));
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
});
