import { describe, expect, it } from "vitest";
import { sessionStartBody } from "./session-start.js";

describe("sessionStartBody", () => {
  it("keeps the desktop default for mouse screens", () => {
    expect(sessionStartBody({ touch: false, width: 1440, height: 900 })).toEqual({
      initialUrl: "https://github.com/login",
    });
  });

  it("gives a phone a page its size, rendered at 2x", () => {
    expect(sessionStartBody({ touch: true, width: 390.5, height: 664 })).toEqual({
      initialUrl: "https://github.com/login",
      viewport: { w: 391, h: 664 },
      deviceScaleFactor: 2,
    });
  });

  it("gives a tablet its size at 1x", () => {
    expect(sessionStartBody({ touch: true, width: 1024, height: 1366 })).toEqual({
      initialUrl: "https://github.com/login",
      viewport: { w: 1024, h: 1366 },
    });
  });
});
