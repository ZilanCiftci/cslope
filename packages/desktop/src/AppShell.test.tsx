import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { AppShell } from "./AppShell";
import { useAppStore } from "./store/app-store";

const drawn = vi.hoisted(() => ({ titleBar: 0 }));
vi.mock("./components/TitleBar", () => ({
  TitleBar: () => {
    drawn.titleBar++;
    return null;
  },
}));

describe("AppShell", () => {
  afterEach(cleanup);

  it("follows the cursor in the status bar without drawing the rest of the window again", () => {
    render(<AppShell />);
    const before = drawn.titleBar;
    expect(before).toBeGreaterThan(0);
    act(() => useAppStore.getState().setCursorWorld([12.25, -6.5]));
    expect(screen.getByText("12.25")).toBeInTheDocument();
    expect(screen.getByText("-6.50")).toBeInTheDocument();
    act(() => useAppStore.getState().setCursorWorld([1, 2]));
    expect(screen.queryByText("12.25")).toBeNull();
    expect(screen.getByText("1.00")).toBeInTheDocument();
    expect(drawn.titleBar).toBe(before);
  });
});
