// Keeps JB Flow on one design system. Colors, radii and status tones come from
// design-tokens.css, so every theme (and the polish look) can restyle them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const files = readdirSync(".");
const css = files.filter((name) => name.endsWith(".css"));
const source = files.filter(
  (name) => /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts"),
);
const uiSource = readdirSync("components/ui")
  .filter((name) => /\.(ts|tsx)$/.test(name))
  .map((name) => `components/ui/${name}`);

const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "");

test("TSX uses tone classes, not Tailwind palette colors", () => {
  const palette =
    /\b(?:text|bg|border|ring|fill|stroke|from|via|to|shadow|outline|decoration)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}\b/;
  const offenders = [...source, ...uiSource].flatMap((name) =>
    readFileSync(name, "utf8")
      .split("\n")
      .map((line, index) => ({ name, line: index + 1, text: line }))
      .filter(({ text }) => palette.test(text)),
  );
  assert.deepEqual(
    offenders.map(({ name, line, text }) => `${name}:${line} ${text.trim()}`),
    [],
    "Use tone() from tone.ts (a .jf-tone-* class) so themes can restyle status colors.",
  );
});

test("stylesheets read colors from tokens", () => {
  const raw = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
  const offenders = css
    .filter((name) => name !== "design-tokens.css")
    .filter((name) => raw.test(withoutComments(readFileSync(name, "utf8"))));
  assert.deepEqual(offenders, [], "Raw colors belong in design-tokens.css or a theme.");
});

test("border radii stay on the scale", () => {
  const allowed = /^(?:0|50%|inherit|var\(--jf-radius-(?:xs|sm|md|lg|xl|pill)\))$/;
  const offenders = css
    .filter((name) => name !== "design-tokens.css")
    .flatMap((name) =>
      [...withoutComments(readFileSync(name, "utf8")).matchAll(/border(?:-[a-z]+)*-radius:\s*([^;]+);/g)]
        .map((match) => match[1].trim())
        .filter((value) => !value.split(/\s+/).every((part) => allowed.test(part)))
        .map((value) => `${name}: ${value}`),
    );
  assert.deepEqual(offenders, [], "Use --jf-radius-xs/sm/md/lg/xl/pill from design-tokens.css.");
});

test("blur and masks are written unprefixed", () => {
  // bb's CSS build adds vendor prefixes itself. Given a hand-written pair it can
  // keep only the -webkit- one, which Chromium ignores for backdrop-filter, so
  // the blur is lost.
  const offenders = css.filter((name) =>
    /-webkit-(?:backdrop-filter|mask)/.test(withoutComments(readFileSync(name, "utf8"))),
  );
  assert.deepEqual(offenders, [], "Write backdrop-filter and mask unprefixed.");
});

/** Every innermost `selector { declarations }` rule, with each selector of a list on its own. */
function rules(name: string): { selectors: string[]; body: string }[] {
  const text = withoutComments(readFileSync(name, "utf8"));
  return [...text.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map((match) => {
    const selectors: string[] = [];
    let depth = 0;
    let current = "";
    for (const char of match[1]) {
      if (char === "(") depth++;
      if (char === ")") depth--;
      if (char === "," && depth === 0) {
        selectors.push(current.trim());
        current = "";
      } else current += char;
    }
    selectors.push(current.trim());
    return { selectors, body: match[2] };
  });
}

test("only menus, popovers and dialogs get a backdrop blur", () => {
  // A blur makes the GPU draw what's behind it offscreen on every frame.
  // Something under the timeline, the sidebar or a pane always moves while a
  // thread works, and on some GPUs the area flickers. Menus, popovers and
  // dialogs are short-lived and sit over a page that holds still.
  const transient =
    /\[role="menu"\]|data-radix-popper-content-wrapper|data-slot="(?:popover|hover-card|select|dropdown-menu|context-menu)-content"|data-slot="(?:dialog|drawer)-overlay"|\[data-jf-dialog(?:-overlay)?\]/;
  const offenders = css.flatMap((name) =>
    rules(name)
      .filter(({ body }) => /backdrop-filter:\s*(?!none\b)/.test(body))
      .flatMap(({ selectors }) => selectors.filter((selector) => !transient.test(selector)))
      .map((selector) => `${name}: ${selector}`),
  );
  assert.deepEqual(offenders, [], "Use a solid or translucent fill instead of a blur here.");
});

test("the content sheet doesn't clip its content", () => {
  // A rounded clip round the timeline costs four offscreen passes per frame
  // while a thread works (measured), which flickers on some GPUs. The sheet
  // rounds its own background and covers its corner with a cap instead.
  const sheet = /app-layout-root"\]\s*>\s*main(?:\s*>\s*\[data-app-content-shell\])?$|\[data-app-content-shell\]$/;
  const offenders = css.flatMap((name) =>
    rules(name)
      .filter(({ selectors, body }) =>
        selectors.some((selector) => sheet.test(selector)) &&
        /(?:^|;)\s*(?:overflow(?:-[xy])?:\s*(?:clip|hidden)|clip-path:|contain:[^;]*\bpaint\b|mask(?:-image)?:)/.test(body),
      )
      .map(({ selectors }) => `${name}: ${selectors.join(", ")}`),
  );
  assert.deepEqual(offenders, [], "Paint a corner cap over the sheet's corner instead of clipping it.");
});

test("font sizes come from the type scale", () => {
  // Literal sizes bypass the skins' scales (Quiet sets type a step larger).
  // clamp() is allowed for fluid titles.
  const allowed = /^(?:var\(--jf-text-(?:2xs|xs|sm|base|md|lg|xl)\)|clamp\(.+\)|inherit)$/;
  const offenders = css
    .filter((name) => name !== "design-tokens.css")
    .flatMap((name) =>
      [...withoutComments(readFileSync(name, "utf8")).matchAll(/font-size:\s*([^;]+);/g)]
        .map((match) => match[1].trim())
        .filter((value) => !allowed.test(value))
        .map((value) => `${name}: ${value}`),
    );
  assert.deepEqual(offenders, [], "Use --jf-text-2xs/xs/sm/base/md/lg/xl from design-tokens.css.");
  const tailwind = /\btext-\[\d+(?:\.\d+)?(?:px|rem|em)\]/;
  const tsxOffenders = source.flatMap((name) =>
    readFileSync(name, "utf8")
      .split("\n")
      .map((line, index) => ({ name, line: index + 1, text: line }))
      .filter(({ text }) => tailwind.test(text))
      .map(({ name, line, text }) => `${name}:${line} ${text.trim()}`),
  );
  assert.deepEqual(tsxOffenders, [], "Use text-[length:var(--jf-text-2xs)] or text-[length:var(--jf-text-xs)].");
});

test("heavy weights use --jf-weight-strong", () => {
  // One token, so Quiet can carry hierarchy with size and space instead.
  const offenders = css
    .filter((name) => name !== "design-tokens.css")
    .flatMap((name) =>
      [...withoutComments(readFileSync(name, "utf8")).matchAll(/font(?:-weight)?:\s*([^;]+);/g)]
        .map((match) => match[1].trim())
        .filter((value) => /(?:^|\s)(?:bold|bolder|(?:5[5-9]|[6-9]\d)\d)(?:\s|$)/.test(value))
        .map((value) => `${name}: ${value}`),
    );
  assert.deepEqual(offenders, [], "Use var(--jf-weight-strong) for weights of 550 and above.");
});
