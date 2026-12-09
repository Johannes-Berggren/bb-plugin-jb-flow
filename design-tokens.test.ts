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

// Stylesheets not yet moved onto the tokens. Remove a file from a list when it
// is migrated; never add one.
const LEGACY_RAW_COLORS = new Set([
  "callouts.css",
  "conductor-brief.css",
  "conductor-page.css",
  "pane-edge-hints.css",
  "pane-strip.css",
  "tab-switcher.css",
  "workspaces.css",
]);
const LEGACY_RADII = new Set([
  "callouts.css",
  "catch-up.css",
  "conductor-brief.css",
  "conductor-page.css",
  "decision-choices.css",
  "flow-ui.css",
  "high-cost-model.css",
  "inline-code-copy.css",
  "live-activity.css",
  "palette.css",
  "pane-appearance.css",
  "pane-commands.css",
  "pane-edge-hints.css",
  "pane-strip.css",
  "split-scroll.css",
  "tab-switcher.css",
  "thread-controls.css",
  "timeline-activity.css",
  "workspaces.css",
]);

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
    .filter((name) => name !== "design-tokens.css" && !LEGACY_RAW_COLORS.has(name))
    .filter((name) => raw.test(withoutComments(readFileSync(name, "utf8"))));
  assert.deepEqual(offenders, [], "Raw colors belong in design-tokens.css or a theme.");
});

test("border radii stay on the scale", () => {
  const allowed = /^(?:0|50%|inherit|var\(--jf-radius-(?:xs|sm|md|lg|xl|pill)\))$/;
  const offenders = css
    .filter((name) => name !== "design-tokens.css" && !LEGACY_RADII.has(name))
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

test("legacy lists only name files that still need migrating", () => {
  for (const name of LEGACY_RAW_COLORS) assert.ok(css.includes(name), `${name} no longer exists`);
  for (const name of LEGACY_RADII) assert.ok(css.includes(name), `${name} no longer exists`);
});
