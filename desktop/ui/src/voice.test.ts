import { beforeEach, describe, expect, it } from "vitest";
import { memberGain, prefs } from "./voice";

describe("prefs", () => {
  it("defaults the output volume to 100", () => {
    expect(prefs.outputVolume).toBe(100);
  });
});

describe("per-member volume", () => {
  beforeEach(() => localStorage.clear());

  it("defaults to 100 for anyone not set yet", () => {
    expect(prefs.memberVolume(42)).toBe(100);
  });

  it("stores per user id under treehouse.memberVolume.<id>, rounded", () => {
    prefs.setMemberVolume(7, 64.6);
    expect(localStorage.getItem("treehouse.memberVolume.7")).toBe("65");
    expect(prefs.memberVolume(7)).toBe(65);
    expect(prefs.memberVolume(8)).toBe(100);
  });

  it("clamps to 0..200 when writing", () => {
    prefs.setMemberVolume(7, 500);
    expect(prefs.memberVolume(7)).toBe(200);
    prefs.setMemberVolume(7, -30);
    expect(prefs.memberVolume(7)).toBe(0);
  });

  it("clamps or defaults stored junk", () => {
    localStorage.setItem("treehouse.memberVolume.1", "9999");
    localStorage.setItem("treehouse.memberVolume.2", "-5");
    localStorage.setItem("treehouse.memberVolume.3", "loud");
    localStorage.setItem("treehouse.memberVolume.4", "");
    expect(prefs.memberVolume(1)).toBe(200);
    expect(prefs.memberVolume(2)).toBe(0);
    expect(prefs.memberVolume(3)).toBe(100);
    expect(prefs.memberVolume(4)).toBe(100);
  });

  it("memberGain multiplies the member and output percentages", () => {
    expect(memberGain(100, 100)).toBe(1);
    expect(memberGain(200, 50)).toBe(1);
    expect(memberGain(150, 100)).toBe(1.5);
    expect(memberGain(0, 100)).toBe(0);
  });
});
