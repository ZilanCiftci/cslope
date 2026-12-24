import { describe, expect, it } from "vitest";
import { keptOrder } from "./conversation";

describe("the order kept of an answer's blocks (issue #267)", () => {
  it("is left out when it is thinking, text, calls", () => {
    expect(keptOrder(["thinking", "thinking", { text: 4 }, "call", "call"], true, true)).toBeUndefined();
    expect(keptOrder([{ text: 4 }], true, true)).toBeUndefined();
    expect(keptOrder([], true, true)).toBeUndefined();
  });

  it("joins the text around a block that is not kept", () => {
    const streamed = keptOrder([{ text: 3 }, "thinking", { text: 2 }, "call", { text: 1 }], true, true);
    expect(streamed).toEqual([{ text: 3 }, "thinking", { text: 2 }, "call", { text: 1 }]);
    expect(keptOrder(streamed!, false, true)).toEqual([{ text: 5 }, "call", { text: 1 }]);
    // (cut off or cancelled: neither thinking nor calls are kept, so the text is one block)
    expect(keptOrder(streamed!, false, false)).toBeUndefined();
    expect(streamed).toEqual([{ text: 3 }, "thinking", { text: 2 }, "call", { text: 1 }]);
  });
});
