import { describe, expect, it } from "vitest";
import { decodeEntries } from "../src/consumer.js";

describe("decodeEntries", () => {
  it("separates valid events from poison entries", () => {
    const good = { id: "6f1c1f3e-8a0e-4b8e-9b55-7a1c2b3d4e5f", ts: new Date().toISOString() };
    const res = decodeEntries([
      ["1-0", ["e", JSON.stringify(good)]],
      ["2-0", ["e", "{not json"]],
      ["3-0", ["x", "{}"]],
      ["4-0", ["e", JSON.stringify({ foo: 1 })]],
    ]);
    expect(res.ids).toEqual(["1-0"]);
    expect(res.events[0]!.id).toBe(good.id);
    expect(res.poison).toEqual(["2-0", "3-0", "4-0"]);
  });
});
