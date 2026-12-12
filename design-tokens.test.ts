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
