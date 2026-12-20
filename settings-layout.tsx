import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBbNavigate, useSettings } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { flowSettings } from "./flow-settings";
import "./settings-layout.css";

const groups = [
  { first: "polishShell", title: "Appearance & themes", icon: "Layers" },
  { first: "workspaces", title: "Workspace tabs", icon: "Folder" },
  { first: "palette", title: "Search & shortcuts", icon: "Search" },
  { first: "nowQueue", title: "Triage & focus", icon: "Target" },
  { first: "highlightActivePane", title: "Split panes", icon: "Columns2" },
  { first: "compactThreadControls", title: "Messages & replies", icon: "MessageSquare" },
  { first: "expandPlans", title: "Plans & models", icon: "FileText" },
  { first: "threadMonitor", title: "Status reports", icon: "ListView" },
  { first: "reviewMerge", title: "Automation", icon: "Zap" },
  { first: "advancedConfig", title: "Advanced", icon: "Settings" },
] as const satisfies readonly { first: keyof typeof flowSettings; title: string; icon: string }[];

type Target = { title: string; element: HTMLElement };
type Row = { element: HTMLElement; text: string };
type Layout = {
  toolbar: HTMLElement;
  headings: (Target & { icon: string; rows: Row[] })[];
  panels: (Target & { text: string })[];
  attached: () => boolean;
  dispose: () => void;
};

// The SDK puts custom sections after one flat form. Only decorate this
// instance when BB exposes the expected rows. Never move or clone inputs.
function attachLayout(detail: HTMLElement): Layout | null {
  const sections = detail.querySelector<HTMLElement>(':scope > [data-testid="plugin-settings-sections"]');
  const fields = Object.values(flowSettings);
  const form = detail.querySelector<HTMLElement>("[data-settings-anchor]")?.parentElement;
  const panel = form?.parentElement;
  if (!sections || !form || !panel || fields[0] !== flowSettings[groups[0].first]) return null;
  const rows = Array.from(form.children) as HTMLElement[];
  if (rows.length !== fields.length || rows.some((row, i) => row.dataset.settingsAnchor !== fields[i].label)) return null;

  const panels = Array.from(sections.children).flatMap((panel) => {
    const title = panel.querySelector(":scope > h3")?.textContent;
    if (!title) return [];
    const description = panel.querySelector("p")?.textContent ?? "";
    return [{ element: panel as HTMLElement, title, text: (title + " " + description).toLowerCase() }];
  });
  const toolbar = document.createElement("div");
  form.before(toolbar);
  const headings: Layout["headings"] = [];
  fields.forEach((field, index) => {
    const group = groups.find(({ first }) => flowSettings[first] === field);
    if (group) {
      const element = document.createElement("div");
      rows[index].before(element);
      headings.push({ ...group, element, rows: [] });
    }
    const heading = headings[headings.length - 1];
    heading.rows.push({
      element: rows[index],
      text: [heading.title, field.label, field.description].join(" ").toLowerCase(),
    });
  });
  form.classList.add("jf-preferences");
  panel.classList.add("jf-preferences-panel");
  sections.classList.add("jf-setup");
  return {
    toolbar, headings, panels,
    attached: () => detail.contains(toolbar) && toolbar.nextElementSibling === form &&
      rows.every((row) => row.parentElement === form),
    dispose() {
      toolbar.remove();
      for (const { element } of headings) element.remove();
      for (const element of [...rows, ...panels.map((p) => p.element)]) element.removeAttribute("data-jf-filtered");
      form.classList.remove("jf-preferences");
      panel.classList.remove("jf-preferences-panel");
      sections.classList.remove("jf-setup");
    },
  };
}

/** Anchor in our first settings slot. BB can finish loading its form after the slot mounts. */
export function SettingsLayout() {
  const anchor = useRef<HTMLSpanElement>(null);
  const enabled = useSettings().values?.polishShell === true;
  const [layout, setLayout] = useState<Layout | null>(null);
  useLayoutEffect(() => {
    const detail = anchor.current?.closest<HTMLElement>('[data-testid^="plugin-detail-"]');
    if (!enabled || !detail) return;
    let current: Layout | null = null;
    const sync = () => {
      if (current?.attached()) return;
      current?.dispose();
      current = attachLayout(detail);
      setLayout(current);
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(detail, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      current?.dispose();
      setLayout(null);
    };
  }, [enabled]);
  return <>
    <span ref={anchor} hidden />
    {enabled && layout && <SettingsIndex layout={layout} />}
  </>;
}

function SettingsIndex({ layout }: { layout: Layout }) {
  const { toolbar, headings, panels } = layout;
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  // Older BB builds still have the Palette instructions in the Skin row.
  const navigate = useBbNavigate() as ReturnType<typeof useBbNavigate> & {
    experimental_toSettings?: (options: { section: "appearance" }) => void;
  };
  const filtering = query.trim() !== "";
  const words = query.trim().toLowerCase().split(/\s+/);
  const matches = ({ text }: Row) => words.every((word) => text.includes(word));
  const targets = [...headings.filter((h) => h.rows.some(matches)), ...panels.filter(matches)];
  useLayoutEffect(() => {
    for (const row of [...headings.flatMap((h) => h.rows), ...panels]) {
      row.element.toggleAttribute("data-jf-filtered", !matches(row));
    }
  });
  // BB's own Settings search can jump to a control while a local filter is active.
  useLayoutEffect(() => {
    if (!filtering) return;
    const observer = new MutationObserver((records) => {
      const hit = records.find(({ target }) => (target as Element).classList.contains("bb-search-flash"));
      if (!hit) return;
      setQuery("");
      requestAnimationFrame(() => (hit.target as Element).scrollIntoView({ block: "center" }));
    });
    for (const heading of headings) {
      for (const row of heading.rows) observer.observe(row.element, { attributes: true, attributeFilter: ["class"] });
    }
    return () => observer.disconnect();
  }, [headings, filtering]);

  return <>
    {createPortal(<>
      <div className="jf-settings-tools">
        <div className="jf-find">
          <Icon name="Search" aria-hidden />
          <Input ref={search} type="search" placeholder="Find a setting" aria-label="Find a setting"
            value={query} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.stopPropagation();
                setQuery("");
              }
            }} />
          {query && <button type="button" aria-label="Clear search" onClick={() => {
            setQuery("");
            search.current?.focus();
          }}><Icon name="X" aria-hidden /></button>}
        </div>
        <div className="jf-jump">
          <select aria-label="Jump to section" value="" disabled={!targets.length} onChange={(event) => {
            const target = targets[Number(event.target.value)]?.element;
            if (!target) return;
            const heading = target.querySelector("h3");
            if (heading) {
              heading.tabIndex = -1;
              heading.focus({ preventScroll: true });
            }
            target.scrollIntoView({ block: "start" });
          }}>
            <option value="" disabled>Jump to</option>
            {targets.map(({ title }, i) => <option key={title} value={i}>{title}</option>)}
          </select>
          <Icon name="ChevronDown" aria-hidden />
        </div>
      </div>
      <div role="status">
        {!targets.length ? "No matching settings. Try a different word." : filtering &&
          <span className="sr-only">{targets.length} matching {targets.length === 1 ? "section" : "sections"}</span>}
      </div>
    </>, toolbar)}
    {headings.map((heading) => createPortal(targets.includes(heading) && (
      <div className="jf-preference-heading">
        <h3><Icon name={heading.icon} aria-hidden />{heading.title}</h3>
        {heading === headings[0] && typeof navigate.experimental_toSettings === "function" &&
          <button type="button" onClick={() => navigate.experimental_toSettings?.({ section: "appearance" })}>
            View palettes <Icon name="ArrowRight" aria-hidden />
          </button>}
      </div>
    ), heading.element, heading.title))}
  </>;
}
