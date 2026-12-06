import { describe, expect, it } from "vitest";
import { swipeAxis, swipeShift } from "./swipe";

describe("swipeAxis", () => {
  it("waits until the touch has travelled a little", () => {
    expect(swipeAxis(3, 2)).toBe("pending");
  });
  it("claims only clearly horizontal gestures", () => {
    expect(swipeAxis(20, 3)).toBe("horizontal");
    expect(swipeAxis(-20, -3)).toBe("horizontal");
    expect(swipeAxis(20, 18)).toBe("vertical");
    expect(swipeAxis(2, 30)).toBe("vertical");
  });
});

describe("swipeShift", () => {
  it("moves after a drag past a quarter of a month, in the direction of the drag", () => {
    expect(swipeShift(-80, 600, 270)).toBe(1);
    expect(swipeShift(80, 600, 270)).toBe(-1);
  });
  it("snaps back from a short, slow drag", () => {
    expect(swipeShift(-40, 600, 270)).toBe(0);
    expect(swipeShift(0, 600, 270)).toBe(0);
  });
  it("takes a short flick but not a twitch", () => {
    expect(swipeShift(-40, 60, 270)).toBe(1);
    expect(swipeShift(-10, 5, 270)).toBe(0);
  });
});
