import { describe, expect, it } from "vitest";
import { createClickCounter, isMacPlatform, macChord, type KeyStep } from "./keys.js";

const ev = (
  key: string,
  code: string,
  mods: Partial<Record<"meta" | "ctrl" | "alt" | "shift", boolean>> = {},
) => ({
  key,
  code,
  metaKey: !!mods.meta,
  ctrlKey: !!mods.ctrl,
  altKey: !!mods.alt,
  shiftKey: !!mods.shift,
});
const keys = (steps: KeyStep[] | "native" | null) =>
  Array.isArray(steps)
    ? steps.map((s) => `${s.type === "down" ? "+" : "-"}${s.key}`).join(" ")
    : steps;

describe("macChord", () => {
  it("sends Command shortcuts as Control, released at once", () => {
    for (const [key, code] of [
      ["a", "KeyA"],
      ["z", "KeyZ"],
      ["f", "KeyF"],
      ["b", "KeyB"],
      ["i", "KeyI"],
      ["k", "KeyK"],
    ]) {
      expect(keys(macChord(ev(key, code, { meta: true })))).toBe(
        `+Control +${key} -${key} -Control`,
      );
    }
    expect(keys(macChord(ev("Z", "KeyZ", { meta: true, shift: true })))).toBe(
      "+Control +z -z -Control",
    );
    expect(keys(macChord(ev("Enter", "Enter", { meta: true })))).toBe(
      "+Control +Enter -Enter -Control",
    );
  });

  it("maps Mac text navigation to its Linux keys", () => {
    expect(keys(macChord(ev("ArrowLeft", "ArrowLeft", { meta: true })))).toBe("+Home -Home");
    expect(keys(macChord(ev("ArrowRight", "ArrowRight", { meta: true, shift: true })))).toBe(
      "+End -End",
    );
    expect(keys(macChord(ev("ArrowUp", "ArrowUp", { meta: true })))).toBe(
      "+Control +Home -Home -Control",
    );
    expect(keys(macChord(ev("ArrowDown", "ArrowDown", { meta: true })))).toBe(
      "+Control +End -End -Control",
    );
    expect(keys(macChord(ev("Backspace", "Backspace", { meta: true })))).toBe(
      "+Shift +Home -Home -Shift +Backspace -Backspace",
    );
    expect(keys(macChord(ev("ArrowLeft", "ArrowLeft", { alt: true })))).toBe(
      "+Control +ArrowLeft -ArrowLeft -Control",
    );
    expect(keys(macChord(ev("ArrowRight", "ArrowRight", { alt: true, shift: true })))).toBe(
      "+Control +ArrowRight -ArrowRight -Control",
    );
    expect(keys(macChord(ev("Backspace", "Backspace", { alt: true })))).toBe(
      "+Control +Backspace -Backspace -Control",
    );
  });

  it("leaves the viewer's own browser and system shortcuts alone", () => {
    for (const [key, code] of [
      ["Tab", "Tab"],
      ["q", "KeyQ"],
      ["w", "KeyW"],
      ["t", "KeyT"],
      ["n", "KeyN"],
      ["l", "KeyL"],
      ["r", "KeyR"],
    ]) {
      expect(macChord(ev(key, code, { meta: true }))).toBe("native");
    }
  });

  it("does not touch Control chords or plain keys", () => {
    expect(macChord(ev("a", "KeyA", { ctrl: true }))).toBeNull();
    expect(macChord(ev("a", "KeyA"))).toBeNull();
    expect(macChord(ev("å", "KeyA", { alt: true }))).toBeNull();
  });
});

describe("isMacPlatform", () => {
  it("knows Macs and iPads from Windows and Linux", () => {
    expect(isMacPlatform({ platform: "MacIntel" })).toBe(true);
    expect(isMacPlatform({ platform: "iPad" })).toBe(true);
    expect(isMacPlatform({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" })).toBe(
      false,
    );
    expect(isMacPlatform({ platform: "Linux x86_64", userAgent: "X11; Linux" })).toBe(false);
  });
});

describe("createClickCounter", () => {
  it("counts double and triple clicks close in time and place", () => {
    const count = createClickCounter();
    expect(count(0, 10, 10, 0)).toBe(1);
    expect(count(200, 11, 10, 0)).toBe(2);
    expect(count(400, 11, 11, 0)).toBe(3);
    expect(count(1500, 11, 11, 0)).toBe(1);
    expect(count(1600, 60, 11, 0)).toBe(1);
    expect(count(1700, 60, 11, 2)).toBe(1);
  });
});
