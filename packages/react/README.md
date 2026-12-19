# @atriumjs/react

React **viewer** for Atrium remote browser sessions: WebSocket connection to your API relay, **JPEG frames** on a `<canvas>`, and optional **embedded browser chrome** (tabs, URL bar, navigation).

**Docs hub:** [`docs/README.md`](../../docs/README.md) · **User guide:** [`docs/user-guide.md`](../../docs/user-guide.md)

## Install

```bash
npm install @atriumjs/react react
```

With pnpm: `pnpm add @atriumjs/react react`.

`@atriumjs/protocol` is installed automatically as a runtime dependency for message parsing and exported types.

Full app walkthrough: [npm quick start](../../docs/quick-start.md).

## Usage

```tsx
import { RemoteBrowser } from "@atriumjs/react";

<RemoteBrowser
  sessionId={session.sessionId}
  viewerToken={session.viewerToken}
  wsUrl={session.wsUrl}
  interactive
  chrome="full"
  onControlChange={(holder) => console.log(holder)}
  onTerminated={(reason) => console.log(reason)}
/>;
```

### Props

| Prop                    | Type                         | Description                                                                                                                            |
| ----------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **`sessionId`**         | `string`                     | Session id (for your UI / logging).                                                                                                    |
| **`viewerToken`**       | `string`                     | Query param added to `wsUrl` as `token` for the viewer WebSocket.                                                                      |
| **`wsUrl`**             | `string`                     | Absolute `ws:` / `wss:` URL from `POST /sessions`.                                                                                     |
| **`interactive`**       | `boolean`                    | When `true` and control is **`human`**, forwards pointer, wheel, and keyboard events from the canvas.                                  |
| **`chrome`**            | `RemoteBrowserChromeOptions` | Optional UI around the canvas (see below). Default: **`none`**.                                                                        |
| **`fullScreen`**        | `boolean`                    | Stretch to fill a fullscreen parent and render an **Exit full screen** bar.                                                            |
| **`onExitFullScreen`**  | `() => void`                 | Called after the viewer exit button asks the document to leave fullscreen. Use for app cleanup.                                        |
| **`showSessionStatus`** | `boolean`                    | Session / control status line. Default: **`true`** if no chrome; **`false`** if any chrome region is on (set explicitly to show both). |
| **`onControlChange`**   | `(holder) => void`           | `agent` \| `human` \| `idle`.                                                                                                          |
| **`onTerminated`**      | `(reason) => void`           | Session ended.                                                                                                                         |
| **`webauthnNotice`**    | `boolean`                    | Default `true`. Show a brief 6s toast when a site attempts a passkey. Set `false` to stay silent.                                      |
| **`onWebAuthnRequest`** | `(req) => void`              | Telemetry / custom-UX hook for passkey attempts (`{ id, ceremony, rpId, origin }`).                                                    |
| **`style`**             | `CSSProperties`              | Root wrapper.                                                                                                                          |

### Optional chrome (`chrome` prop)

Presets:

- **`"none"`** — Canvas only (plus default status line unless disabled).
- **`"minimal"`** — Read-only **URL bar** + **back / forward / reload** (no tab strip).
- **`"full"`** — **Tab strip** + toolbar + URL bar (embedded-browser look).

Custom object (mix and match):

```ts
chrome={{
  showTabStrip: true,
  showToolbar: true,
  showUrlBar: true,
}}
```

Omitted flags default to **`false`**. Use the exported helper to match preset logic in your own UI:

```ts
import { resolveRemoteBrowserChrome } from "@atriumjs/react";

const flags = resolveRemoteBrowserChrome("minimal");
```

### Passkey / WebAuthn — pre-empted, with optional toast

Passkeys are **not supported** in remote browsers. Atrium pre-empts at two layers so most sites never even offer the passkey button (`isUserVerifyingPlatformAuthenticatorAvailable` returns `false`; `--disable-features=WebAuthenticationCableLinking,…`). If a site calls `navigator.credentials.{get,create}` with a `publicKey` anyway, the call is auto-rejected with `NotAllowedError` so the site falls back to password / OTP.

The viewer shows a brief non-blocking **toast** (`role="status"`) when a site attempts a passkey: _"Passkeys aren't available — pick a different sign-in option."_ The toast auto-dismisses after ~6 seconds.

- `webauthnNotice={true}` (default) — show the toast.
- `webauthnNotice={false}` — silent; pair with `onWebAuthnRequest` for custom UX.

### Phones

- A finger drag scrolls the remote page and a tap clicks.
- On touch screens the viewer asks the worker where the page's text fields are. A tap on one focuses a hidden field (`aria-label="Remote keyboard input"`) in the same gesture, so the phone opens its keyboard; typed text, Backspace and Enter go to the remote field. A password field gets the secure keyboard. Fields inside iframes or shadow roots are not detected.
- The hidden field always holds one invisible character, so Backspace works on Android keyboards that send no key event in an empty field. Swipe typing, dictation and autofill arrive too. Short text reaches the page as real key presses; long text (over 32 characters) is inserted in one go.
- `fitViewport` resizes the remote page to the stream area. Pair it with `fullScreen`, and start the session with `viewport` and `deviceScaleFactor: 2` in the `POST /sessions` body so a phone gets a sharp, phone-width page from the first frame.

### Connection

- A dropped connection retries with backoff (0.5 s doubling to 30 s, 24 tries) while a **Reconnecting…** pill with **Retry now** shows. Coming back online or returning to the tab retries at once.
- A connection that hears nothing for 45 s (laptop sleep, Wi-Fi switch) is treated as dropped; the viewer pings every 20 s, so a live link is never that quiet.
- When the retries run out the viewer shows **Lost the connection to the remote browser.** with a **Reconnect** button, and calls `onTerminated("reconnect_exhausted")`. The `reconnect()` handle method does the same as the button.

### Dropdowns

A native `<select>` list opens in its own window, which the stream never shows. When the user clicks one, the worker keeps it closed and sends its options (`select_open`); the viewer draws them as a list over the stream (`role="listbox"`, "Choose an option") and sends the pick back (`select_choose`). Escape or a click outside closes the list without a change. Multi-selects and list boxes (`size` > 1) draw inside the page and work as before.

### Clipboard

Cmd/Ctrl+C and Cmd/Ctrl+X copy the remote selection to the user's clipboard. The write starts inside the key press and finishes when the worker answers, which is what Safari requires. With nothing selected the write fails and `onError` gets `nothing_selected`. Cmd/Ctrl+V pastes the local clipboard into the remote page.

### Pointer coordinates

The live JPEG may be **letterboxed** inside the viewer (`object-fit: contain`) while the session keeps a fixed **viewport** aspect ratio from `hello`. Pointer events are mapped through the **visible image** rectangle so clicks line up with Playwright `page.mouse` coordinates.

### Wire messages handled

JSON frames are parsed with **`parseServerMessage`** from **`@atriumjs/protocol`**. The component updates UI from:

- **`hello`** — viewport, initial control.
- **`control`** — control holder changes.
- **`tabs`** — tab list (`id`, `url`, `title`, `active`); drives the tab strip when enabled.
- **`navigate`**, **`title`** — active page URL / title for the omnibox.

Client messages for chrome actions (when the WebSocket is open):

- **`tab_activate`**, **`tab_close`**, **`back`**, **`forward`**, **`reload`**

### Build

```bash
pnpm --filter @atriumjs/react run build
```

MIT — see repository [`LICENSE`](../../LICENSE).
