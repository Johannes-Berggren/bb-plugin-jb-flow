import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { FlowState } from "./server";
import { SnoozeDialog } from "./dialogs";

function SnoozeHarness() {
  return <SnoozeDialog threadId="a" open onOpenChange={() => {}} />;
}

function daysAhead(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

afterEach(() => cleanup());

describe("SnoozeDialog date picker", () => {
  it("fills the custom field with the picked day and snoozes until it", async () => {
    const slot = renderSlot({ component: SnoozeHarness }, {}, {
      rpc: {
        state_get: () => ({ snoozes: {} }) as unknown as FlowState,
        snooze: (input: { until?: number }) => ({ until: input.until ?? 0, note: null, fromSectionId: null, snoozedAt: 0 }),
      } as never,
    });
    const day = daysAhead(7);
    expect(screen.getByRole("button", { name: "Pick a date" })).toBeTruthy();
    const picker = document.querySelector<HTMLInputElement>('input[type="date"]')!;
    expect(picker.min).toBe(daysAhead(1));
    fireEvent.change(picker, { target: { value: day } });
    const custom = screen.getByLabelText<HTMLInputElement>("Custom snooze time");
    await waitFor(() => expect(custom.value).toBe(day));
    fireEvent.submit(custom.closest("form")!);
    await waitFor(() =>
      expect(slot.rpcCalls.find((call) => call.method === "snooze")?.input).toMatchObject({ threadId: "a", when: day }),
    );
  });
});
