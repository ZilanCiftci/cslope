import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LONG_TITLE, LongTitleTooltip } from "./LongTitleTooltip";

const LONG = "A long explanation that the system would draw on one line far outside the window. ".repeat(2);

function setup() {
  render(
    <>
      <p title={LONG}>long</p>
      <p title="Short">short</p>
      <span>plain</span>
      <LongTitleTooltip />
    </>,
  );
}

describe("LongTitleTooltip", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows a long title in its own wrapped tooltip, then gives the title back", () => {
    setup();
    const el = screen.getByText("long");
    expect(LONG.length).toBeGreaterThanOrEqual(LONG_TITLE);
    fireEvent.mouseOver(el, { clientX: 10, clientY: 10 });
    // The system tooltip is suppressed while the pointer rests on it.
    expect(el.hasAttribute("title")).toBe(false);
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    const tip = screen.getByRole("tooltip");
    expect(tip).toHaveTextContent(LONG.trim());
    expect(tip.style.maxWidth).toBe("340px");
    fireEvent.mouseOut(el, { relatedTarget: screen.getByText("plain") });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(el.getAttribute("title")).toBe(LONG);
  });

  it("measures the box at the window's corner, not squeezed at the pointer, then keeps it inside the window", () => {
    // A layout stand-in: a box against the right edge is squeezed to what is left of the window;
    // at the corner, as wide as its text wants up to its max width.
    const seen: { left: string; top: string; width: string; visibility: string }[] = [];
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute("role") !== "tooltip") return new DOMRect(0, 0, 0, 0);
      seen.push({ left: this.style.left, top: this.style.top, width: this.style.width, visibility: this.style.visibility });
      const left = parseFloat(this.style.left) || 0;
      const room = window.innerWidth - left;
      const width = this.style.width === "max-content" ? Math.min(340, room) : Math.min(340, room, 84);
      return new DOMRect(left, parseFloat(this.style.top) || 0, width, 60);
    });
    try {
      setup();
      const x = window.innerWidth - 20;
      fireEvent.mouseOver(screen.getByText("long"), { clientX: x, clientY: 10 });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      const tip = screen.getByRole("tooltip");
      expect(seen[0]).toEqual({ left: "0px", top: "0px", width: "max-content", visibility: "hidden" });
      // Its full width, moved left of the pointer to fit (8 px from the edge), below the pointer.
      expect(tip.style.left).toBe(`${window.innerWidth - 8 - 340}px`);
      expect(tip.style.top).toBe("28px");
      expect(tip.style.visibility).toBe("visible");
    } finally {
      rect.mockRestore();
    }
  });

  it("leaves short titles to the system", () => {
    setup();
    const el = screen.getByText("short");
    fireEvent.mouseOver(el);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(el.getAttribute("title")).toBe("Short");
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("hides on a click and restores the title", () => {
    setup();
    const el = screen.getByText("long");
    fireEvent.mouseOver(el);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    fireEvent.mouseDown(el);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(el.getAttribute("title")).toBe(LONG);
  });
});
