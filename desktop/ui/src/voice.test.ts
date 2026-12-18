import { describe, expect, it } from "vitest";
import { prefs } from "./voice";

describe("prefs", () => {
  it("defaults the output volume to 100", () => {
    expect(prefs.outputVolume).toBe(100);
  });
});
