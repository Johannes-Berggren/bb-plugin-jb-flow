# Illustrated themes

Choose **Glow** with polish enabled to see the artwork. A theme is one
self-contained CSS file in BB. The source lives in a folder with the same ID.
Graphite is a palette alone and stays hand-written.

## Make another theme

1. Copy [christmas](christmas) to a new folder under `themes/`. Pick a short
   lowercase ID. Add the ID, name, description and `./themes/<id>.css` to
   `bb.themes` in [package.json](../package.json).
2. Set the light and dark colors in `palette.css`. Keep `--art-accent` and
   `--art-wire` legible against the canvas. Only palette variables go here.
3. Replace the SVGs and edit `art.css`. Keep each file in one declaration
   such as `--winter-sky: url("sky.svg");`. Use local fragment references
   inside each SVG. The builder inlines each file and generates its reduced
   transparency override. Delete unused files.
4. Fill in `designs.json` with eight named designs. Each row pairs a
   `scene` (`<scene>.svg`) with a character (`guest-<guest>.svg`) and a
   distinctive `tint`. Use each once. Keep image declarations above
   `/* Thread layers */` in `art.css`. The declarations below it resolve
   per pane so that each landscape persists through focus, work and panels.
5. Edit the keyframes in `motion.css` and use a unique `jf-` prefix. Add a row
   to the illustrated theme cases in [the UI tests](../shell-appearance.ui.test.tsx).
6. Run `npm run themes`, then `npm run themes:preview -- christmas` with the
   new ID. Open the generated HTML in `dist/`. Replay all four scenes in both
   palettes, then check a narrow phone and split panes in BB.
7. Run `npm test` and commit the source and generated CSS together.
   `npm run themes:check` catches stale output and the builder enforces BB's
   256 KiB limit. No build step runs when someone selects the theme.

## How a thread gets its design

[The assignment function](../thread-art.ts) uses the thread ID for a
preferred index. It keeps the current choices for open threads and assigns
free slots to new arrivals. Closing a thread frees its slot. The split layout
supplies pane IDs, so a tab and its pane share one color. Display titles and
messages play no part. No assignment is written to storage.

The first layer of the idle background is the moving character. The shared
entrance animations move it horizontally. Keep `--art-idle-x` in sync with
the remaining layers. The theme supplies vertical positions and its focus
effect. The standalone preview can replay every design and event.

## Which file controls what?

[illustrated.css](illustrated.css) owns the BB selectors, layout, event
priority, phone sizing and accessibility rules. Change that file once to add
a new surface to every illustrated theme. Keep theme-specific art in the
following custom properties in `art.css`.

| Property after `--art-` | Purpose |
| --- | --- |
| `rest`, `panel` | Full still backgrounds for the composer and an open panel. Center the focal point so it survives cropping. |
| `idle`, `idle-motion` | Full background and finite animations on entry and when work settles. |
| `focus-motion` | Extra animation on the idle layers while the editor has focus. |
| `open`, `open-motion` | Full scene for an expanded thread control. |
| `running`, `running-motion` | Foreground layers over the current still landscape. The active thread monitor takes priority within its own composer. |
| `highlight`, `highlight-motion` | Small light under a selected workspace or open control. |
| `home`, `footer` | New thread panorama (760 × 205) and Triage footer (250 × 135). |
| `home-lights`, `home-motion` | Optional animated overlay for desktop home and Triage. |
| `top-left`, `top-right`, `icon` | New thread corners and section heading icon. |
| `edge`, `margin`, `pattern`, `band` | Thread edges, wide conversation margins, sidebar tile and horizontal trim. |
| `corners`, `selected` | Composer frame and selected workspace tool background. |

Only move decorative backgrounds. Use the same layer order in each keyframe
as in its background declaration. For example, [the train](christmas/train.svg)
stacks eight poses vertically. Its height is 800% of the scene.
[Two animations](christmas/motion.css) move it horizontally and step through
the poses on the vertical axis. The editor stays still and usable throughout.
