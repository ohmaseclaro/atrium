export type Screen = { touch: boolean; width: number; height: number };

const clamp = (n: number, max: number): number => Math.round(Math.min(max, Math.max(240, n)));

/** Body for `POST /atrium/sessions`. Touch screens get a page their own size; phones render it at 2x. */
export function sessionStartBody(screen: Screen): Record<string, unknown> {
  const body: Record<string, unknown> = { initialUrl: "https://github.com/login" };
  if (!screen.touch) return body;
  body.viewport = { w: clamp(screen.width, 3840), h: clamp(screen.height, 2160) };
  if (screen.width < 768) body.deviceScaleFactor = 2;
  return body;
}

export function currentScreen(): Screen {
  return {
    touch: window.matchMedia?.("(pointer: coarse)").matches ?? false,
    width: window.innerWidth,
    height: window.innerHeight,
  };
}
