import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { flowSettings } from "./flow-settings";
import { SettingsLayout } from "./settings-layout";

const bb = vi.hoisted(() => ({ polish: true, openSettings: vi.fn() }));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_Icon: () => null,
  useSettings: () => ({ values: { polishShell: bb.polish } }),
  useBbNavigate: () => ({ experimental_toSettings: bb.openSettings }),
}));

afterEach(() => {
  cleanup();
  bb.polish = true;
  vi.restoreAllMocks();
});

function SettingsPage({ loaded = true, unknown = false } = {}) {
  return <div data-testid="plugin-detail-sample">
    <div>
      {loaded && <div>
        {Object.entries(flowSettings).map(([key, descriptor]) => (
          <div key={key} data-settings-anchor={descriptor.label}>
            <input aria-label={descriptor.label} />
          </div>
        ))}
        {unknown && <div data-settings-anchor="Extra field" />}
      </div>}
    </div>
    <div data-testid="plugin-settings-sections">
      <div><h3>Workspaces</h3><SettingsLayout /></div>
      <div><h3>Repo commands</h3><textarea aria-label="Project commands" /></div>
    </div>
  </div>;
}

test("adds the index after BB loads its fields and opens BB Appearance", async () => {
  const page = render(<SettingsPage loaded={false} />);
  expect(screen.queryByRole("searchbox")).toBeNull();
  page.rerender(<SettingsPage />);
  await screen.findByRole("searchbox");
  const jump = screen.getByRole("combobox", { name: "Jump to section" });
  expect(jump.querySelectorAll("option")).toHaveLength(1 + 10 + 2);
  fireEvent.click(screen.getByRole("button", { name: /View palettes/ }));
  expect(bb.openSettings).toHaveBeenCalledWith({ section: "appearance" });
});

test("filters by description or section, retaining form fields, setup editors and their drafts", () => {
  render(<SettingsPage />);
  const input = screen.getByRole("searchbox");
  const prompt = screen.getByLabelText("Status report prompt") as HTMLInputElement;
  fireEvent.change(prompt, { target: { value: "draft-only-marker" } });
  fireEvent.change(input, { target: { value: "  CHRISTMAS  glow " } });
  expect(screen.getByLabelText("Skin").parentElement!.hasAttribute("data-jf-filtered")).toBe(false);
  expect(prompt.parentElement!.hasAttribute("data-jf-filtered")).toBe(true);
  expect(screen.queryByRole("heading", { name: "Status reports" })).toBeNull();
  expect(screen.getByLabelText("Project commands").parentElement!.hasAttribute("data-jf-filtered")).toBe(true);
  fireEvent.change(input, { target: { value: "repo commands" } });
  expect(screen.getByLabelText("Project commands").parentElement!.hasAttribute("data-jf-filtered")).toBe(false);
  fireEvent.change(input, { target: { value: "draft-only-marker" } });
  expect(screen.getByRole("status").textContent).toContain("No matching");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.getByLabelText("Status report prompt")).toBe(prompt);
  expect(prompt.value).toBe("draft-only-marker");
  expect(document.querySelector("[data-jf-filtered]")).toBeNull();
});

test("jumping focuses the matching section and does not submit an editor", () => {
  render(<SettingsPage />);
  const jump = screen.getByRole("combobox");
  const option = screen.getByRole("option", { name: "Repo commands" }) as HTMLOptionElement;
  const heading = screen.getByRole("heading", { name: "Repo commands" });
  const scroll = vi.fn();
  heading.parentElement!.scrollIntoView = scroll;
  fireEvent.change(jump, { target: { value: option.value } });
  expect(document.activeElement).toBe(heading);
  expect(scroll).toHaveBeenCalledWith({ block: "start" });
});

test("a result from BB Settings search clears the local filter", async () => {
  render(<SettingsPage />);
  const input = screen.getByRole("searchbox") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "swipe" } });
  const row = screen.getByLabelText("Skin").parentElement!;
  row.scrollIntoView = vi.fn();
  row.classList.add("bb-search-flash");
  await waitFor(() => expect(input.value).toBe(""));
  await waitFor(() => expect(row.scrollIntoView).toHaveBeenCalled());
});

test("leaves an unfamiliar form alone and removes its decorations when polish is off", () => {
  const page = render(<SettingsPage unknown />);
  expect(screen.queryByRole("searchbox")).toBeNull();
  page.unmount();
  const view = render(<SettingsPage />);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "glow" } });
  bb.polish = false;
  view.rerender(<SettingsPage />);
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(document.querySelector(".jf-preferences, .jf-setup, [data-jf-filtered]")).toBeNull();
  expect(document.querySelectorAll("[data-settings-anchor]")).toHaveLength(Object.keys(flowSettings).length);
});
