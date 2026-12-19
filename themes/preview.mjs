// Replay the same generated CSS and state selectors BB uses, offline.
import { designProperties } from "../thread-art.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const themes = JSON.parse(read("package.json")).bb.themes;
const theme = themes.find(({ id }) => id === process.argv[2]);
if (!theme || !read(theme.css).includes("--art-idle:")) {
  throw Error("Pass an illustrated theme ID, e.g. npm run themes:preview -- christmas");
}
const designs = JSON.parse(read("themes/" + theme.id + "/designs.json"));
const title = theme.name.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
const html = `<!doctype html>
<html lang="en" class="jb-flow-shell jf-glow dark">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
${read(theme.css)}
* { box-sizing: border-box }
body { margin: 0; background: var(--canvas); color: var(--ink); font: 14px system-ui, sans-serif }
main { margin: auto; padding: 18px clamp(14px, 4%, 30px); max-width: 900px }
header, nav { display: flex; align-items: center; gap: 6px }
header { justify-content: space-between; margin-bottom: 16px }
h1 { font: bold clamp(18px, 5vw, 30px) Georgia, serif; margin: 0; color: var(--art-accent) }
form { border: 1px solid var(--art-wire); border-radius: 15px }
html.jb-flow-shell.jf-glow [data-thread-window] form[data-promptbox]::before {
  max-height: 140px; aspect-ratio: 6.5;
}
form[data-focus] { --art-focus: var(--art-focus-motion) }
button {
  padding: 8px 11px; border-radius: 10px; cursor: pointer; font: 600 13px system-ui, sans-serif;
  background: var(--card); color: var(--ink); border: 1px solid var(--border);
}
button[aria-pressed="true"] { background: var(--primary); color: var(--primary-foreground) }
nav { flex-wrap: wrap; padding: 12px 8px }
nav button { flex: auto; padding-inline: clamp(3px, 1.2vw, 10px) }
.designs { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: 6px; padding: 8px 0 16px }
.designs button { font-size: 12px; padding: 7px 3px; border-top: 3px solid var(--swatch) }
@media (max-width: 560px) { .designs { grid-template-columns: repeat(2, minmax(0,1fr)) } }
small { color: var(--muted-foreground); display: block; margin-top: 16px }
@media (prefers-reduced-motion: no-preference) { #still { display: none } }
@media (prefers-reduced-motion: reduce) { #replay { display: none } }
</style>
<main data-thread-window>
  <header><h1>${title}</h1><button id="mode">Light</button></header>
  <nav class="designs" aria-label="Thread design"></nav>
  <div data-app-composer>
    <span hidden class="jf-live-card" data-active="false"></span>
    <span hidden class="jf-thread-control-toggle" aria-expanded="false"></span>
    <form data-promptbox>
      <nav aria-label="Replay scene">
        <button type="button" data-scene="idle" aria-pressed="true">Idle</button>
        <button type="button" aria-pressed="false" data-scene="focus">Focus</button>
        <button type="button" aria-pressed="false" data-scene="running">Working</button>
        <button type="button" aria-pressed="false" data-scene="open">Panel</button>
      </nav>
    </form>
  </div>
  <small id="replay">Choose a scene to replay its animation.</small>
  <small id="still">Reduced motion is on. Showing still artwork.</small>
</main>
<script>
const root = document.documentElement;
const mode = document.querySelector("#mode");
mode.onclick = () => {
  const dark = root.classList.toggle("dark");
  mode.textContent = dark ? "Light" : "Dark";
};
const form = document.querySelector("form");
const designs = ${JSON.stringify(designs.map(({ name, tint }, index) => ({ name, tint, css: designProperties(index) }))).replaceAll("<", "\\u003c")};
const picker = document.querySelector(".designs");
const buttons = document.querySelectorAll("[data-scene]");
for (const button of buttons) {
  button.onclick = () => {
    const scene = button.dataset.scene;
    for (const other of buttons) other.setAttribute("aria-pressed", String(other === button));
    document.querySelector(".jf-live-card").dataset.active = String(scene === "running");
    document.querySelector(".jf-thread-control-toggle").setAttribute("aria-expanded", String(scene === "open"));
    form.toggleAttribute("data-focus", scene === "focus");
    for (const animation of form.getAnimations({ subtree: true })) animation.currentTime = 0;
  };
}
for (const design of designs) {
  const option = document.createElement("button");
  option.textContent = design.name;
  option.style.setProperty("--swatch", design.tint);
  option.onclick = () => {
    for (const other of picker.children) other.setAttribute("aria-pressed", String(other === option));
    document.body.style.cssText = design.css;
    for (const animation of form.getAnimations({ subtree: true })) animation.currentTime = 0;
  };
  picker.append(option);
}
picker.firstElementChild.click();
</script>
</html>`;
mkdirSync(new URL("dist/", root), { recursive: true });
const file = "dist/" + theme.id + ".html";
writeFileSync(new URL(file, root), html);
console.log(file);
