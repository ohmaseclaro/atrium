export type KeyStep = { type: "down" | "up"; key: string; code: string };

type KeyLike = {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
};

export function isMacPlatform(nav: { platform?: string; userAgent?: string } = navigator): boolean {
  return /Mac|iPhone|iPad|iPod/.test(nav.platform ?? "") || /Mac OS X/.test(nav.userAgent ?? "");
}

const CODES: Record<string, string> = {
  Control: "ControlLeft",
  Shift: "ShiftLeft",
  Home: "Home",
  End: "End",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  Backspace: "Backspace",
  Delete: "Delete",
  Enter: "Enter",
};

/** Presses `key` with `mods` held, then lets go of everything, so nothing waits on a keyup. */
function tap(key: string, mods: string[] = []): KeyStep[] {
  const code = CODES[key] ?? (/^[a-z]$/.test(key) ? `Key${key.toUpperCase()}` : key);
  const down = (k: string): KeyStep => ({ type: "down", key: k, code: CODES[k] ?? k });
  const up = (k: string): KeyStep => ({ type: "up", key: k, code: CODES[k] ?? k });
  return [
    ...mods.map(down),
    { type: "down", key, code },
    { type: "up", key, code },
    ...[...mods].reverse().map(up),
  ];
}

const CMD_AS_CTRL = new Set(["a", "z", "f", "b", "i", "k"]);

/**
 * Mac viewer → Linux Chromium. Returns the key presses to send for a Command or Option chord,
 * `"native"` for a Command chord that belongs to the viewer's own browser or system, or `null`
 * when the event needs no translation. Command and Option never reach the remote page
 * themselves, so a missing keyup while Command is held cannot leave a key pressed there.
 */
export function macChord(ev: KeyLike): KeyStep[] | "native" | null {
  if (ev.ctrlKey) return null;
  const shift = ev.shiftKey;
  if (ev.metaKey) {
    switch (ev.key) {
      case "ArrowLeft":
        return tap("Home");
      case "ArrowRight":
        return tap("End");
      case "ArrowUp":
        return tap("Home", ["Control"]);
      case "ArrowDown":
        return tap("End", ["Control"]);
      case "Backspace":
        return [...tap("Home", shift ? [] : ["Shift"]), ...tap("Backspace")];
      case "Delete":
        return [...tap("End", shift ? [] : ["Shift"]), ...tap("Delete")];
      case "Enter":
        return tap("Enter", ["Control"]);
    }
    const letter = /^Key([A-Z])$/.exec(ev.code)?.[1]?.toLowerCase();
    if (letter && CMD_AS_CTRL.has(letter)) return tap(letter, ["Control"]);
    return "native";
  }
  if (ev.altKey) {
    if (
      ev.key === "ArrowLeft" ||
      ev.key === "ArrowRight" ||
      ev.key === "Backspace" ||
      ev.key === "Delete"
    ) {
      return tap(ev.key, ["Control"]);
    }
  }
  return null;
}

/** Modifier keys a Mac viewer keeps to itself; see `macChord`. */
export function isMacOnlyModifier(key: string): boolean {
  return key === "Meta" || key === "Alt" || key === "OS";
}

/**
 * Counts consecutive presses the way an OS does, so double and triple clicks select a word and
 * a line remotely. `now` in ms; `x`/`y` in viewer pixels.
 */
export function createClickCounter(intervalMs = 500, slopPx = 5) {
  let last: { t: number; x: number; y: number; button: number; count: number } | null = null;
  return (now: number, x: number, y: number, button: number): number => {
    const again =
      last != null &&
      last.button === button &&
      now - last.t <= intervalMs &&
      Math.abs(x - last.x) <= slopPx &&
      Math.abs(y - last.y) <= slopPx;
    const count = again ? last!.count + 1 : 1;
    last = { t: now, x, y, button, count };
    return count;
  };
}
