# How Muse streams its remote browser

Research date: 2026-12-18. "Muse" here is Meta's personal agent (muse.ai, launched September 2026 by
Meta Superintelligence Labs). It gives each user a cloud VM with a Chromium browser that the user can
watch and take over, for example to sign in. No other product called Muse streams a browser, so this is
the one studied.

Only public material was used: Meta's help centre, the muse.ai blog, and the JavaScript that the
logged-out muse.ai landing page loads. No account was used and nothing was typed into Muse.

## What I saw

### Public docs

- Help centre, "How your Muse agent browses the web"
  (https://www.meta.com/en-gb/help/superintelligence/2124746764949121/): the browser lives inside the
  chat and both the user and Muse can control it. The user taps **Open browser** to watch,
  **Take control of the browser** to pause the agent, and **Stop the task** to end it. A separate
  Chrome extension mode drives the user's own Chrome; there, clicking the page or pressing Esc takes
  over.
- Blog, "Security and Safety for AI Agents: Our Approach with Muse"
  (https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse):
  - the browser is an up-to-date Chromium behind a virtualization layer inside the user's VM;
  - a broker outside the agent's sandbox owns the Chrome DevTools Protocol connection, and the
    agent only gets a narrow interface to it (an accessibility-tree snapshot, no page JavaScript,
    DevTools disabled);
  - while the user has control the agent is paused and cannot act;
  - for sign-in, a dedicated client form sends the username and password to a credential service
    outside the sandbox, which injects them into the browser when needed, so the model never sees
    them;
  - the iOS and Android apps connect directly to the VM over an encrypted transport.
- Blog, "Securing Muse" (https://muse.ai/blog/securing-muse): the Android app hosts a privileged
  web view, so at least part of the phone UI is the same web client.

### Public client code

The landing page is a Next.js (Turbopack) app. It loads 54 chunks from
`https://muse.ai/_next/static/immutable/chunks/`, and those chunks reference 78 more, all fetchable
without a cookie: 132 files, about 43 MB, most of it 57 locale string bundles. Source maps are not
public: chunks end with `//# sourceMappingURL=<name>.js.map` and that URL returns 404.

The viewer component itself is **not** in any public chunk. Its string keys appear only in the locale
bundles, and every app route (`/home`, `/app`, `/browser`, `/settings`) answers
`401 {"error":"Authentication required"}`. So I stopped at the public pages. Everything below comes from
UI strings, analytics event names and logging schemas, not from the viewer's code.

Evidence, by chunk:

- `3osm9g4_wowin.js` (en_GB strings) has the browser panel's labels:
  - "Browser session canvas" and "Browser session viewer" (accessible names);
  - "Browser keyboard input", a separate accessible element for typing;
  - "Too much text to type at once. Please enter a smaller amount.";
  - "Take control of the browser", "Done", "Hand browser control back to the assistant";
  - "Copy", "Paste", "From this device to the currently focused browser field", "Device clipboard",
    "Device clipboard unavailable";
  - "Shift + right-click for browser menu";
  - "To paste text cut in the browser, press Esc, then Ctrl+Shift+V.";
  - "Browser connection lost", "Reconnect to the browser", "Automatic reconnect did not restore the
    browser connection.";
  - "Open browser windows", "Close browser window: {window title}";
  - "View on your phone to see details or take over." and "See details or take over on your other
    device.";
  - "The agent will stop where it is. Its browser window will stay open so that you can take control.";
  - a sign-in form: "Username or email address", "Password", "Show password", "Save to secure
    credentials store", "Use once", "Enter verification code", "Screenshot of the page in the browser",
    plus sign-in by email link or one-time code.
- `0zpxtg3zebc31.js` (click events): `browser_session_take_control_click`,
  `browser_session_release_control_click`, `browser_session_control_conflict_dismiss_click`,
  `browser_session_copy_to_device_click`, `browser_session_paste_from_device_click`,
  `browser_session_reconnect_click`, `browser_session_refresh_environment_click`,
  `browser_session_window_tab_click`, `browser_session_window_tab_close_click`,
  `browser_credential_capture_submit_click`.
- `2hpq407grwfo0.js` (impressions): `browser_session_viewer_impression`,
  `browser_session_control_conflict_impression`,
  `browser_session_device_clipboard_controls_impression`,
  `browser_task_card_other_device_note_impression`.
- `1u9fa49j3sd46.js` (client logging schema): a Noise handshake over X25519 (`noise_message_2`,
  `NoiseX25519UnavailableError`, `x25519_backend: webcrypto | libsodium`), VM attestation fields
  (`attestation_failed`, `confidential_downgrade`), WebSocket close fields (`close_code`,
  `ready_state`, `was_clean`, `current_socket`) and `lease_session_cleanup_failed`.
- `2_2w47vgr-cjs.js` is a libsodium build (`crypto_secretstream_xchacha20poly1305_*`).
- `088ww4to29fa4.js` names loggers `hatch.browser_session` and
  `hatch.browser_session.node_blocklist`; `2zn7no683t5oh.js` has `side_panel_browser_session` and
  `browser_debug_lease_info` ("Hatch" was the internal project name).
- No public chunk contains `RTCPeerConnection`, `MediaSource`, `VideoDecoder` or a `<video>` player
  for the browser. That rules nothing out, because the viewer chunk is private.

## What is inference

- **Transport.** The client opens a WebSocket through a gateway and runs an end-to-end Noise channel
  to the VM inside it, with libsodium or WebCrypto for X25519 and XChaCha20-Poly1305. The browser
  stream probably rides that channel too, since the blog says the apps talk to the VM directly over
  an encrypted transport. WebRTC would need its own DTLS path past the gateway; nothing public points
  to it.
- **Frames.** The viewer draws on a canvas. With a CDP broker already in place, the cheapest source is
  `Page.startScreencast` images (JPEG or PNG) sent over the socket, which is what Atrium does. A real
  video encoder (H.264 or VP8 from a virtual display) is possible but unconfirmed.
- **Headed or headless.** "Shift + right-click for browser menu" and "press Esc, then Ctrl+Shift+V"
  suggest a real browser window with its own context menu and clipboard, so most likely headed
  Chromium on a virtual display. The right-click line may also mean Shift+right-click opens the
  viewer's own menu; the strings do not settle it.
- **Keyboard on phones.** A "Browser keyboard input" element separate from the canvas is the
  standard trick: a visually hidden text field takes focus, the phone opens its keyboard for it, and
  the client forwards what is typed. The cap on "text to type at once" means typed text is sent as
  text (an insert-text call), not only as key events. When the field gets focus, and whether it
  follows the remote page's focus, is not visible.
- **Sign-in.** Muse avoids most typing into the stream: the credential form is a native UI that
  shows a screenshot of the page next to normal inputs, so the phone keyboard, autofill and
  1Password work, and the secret goes to the credential service rather than through the agent.
- **Phone viewport.** Nothing public shows how the remote viewport is sized. "View on your phone to
  see details or take over" suggests that takeover from some surfaces is sent to the native app
  instead.
- **Takeover and handback.** Control has an owner per device ("control conflict" when another device
  holds it). Taking control pauses the agent; "Done" releases it back. Stop can leave the window open
  so the user can keep going.
- **Lifecycle.** Browsers are leased per task or session (`lease_session_cleanup_failed`,
  `browser_debug_lease_info`), windows persist across tasks, and a reconnect button recreates the
  live connection.

## Atrium compared with Muse

"Atrium before" is the state before the changes described in the next section.

| Area                  | Muse (seen or inferred)                                          | Atrium before                                      |
| --------------------- | ---------------------------------------------------------------- | -------------------------------------------------- |
| Browser               | Chromium in a per-user VM; CDP held by a broker (seen)           | Headed Chromium under Xvfb in a worker container   |
| Transport             | WebSocket through a gateway, Noise E2E channel inside (inferred) | WebSocket over TLS, viewer to core to worker       |
| Frames                | Canvas; screencast images likely (inferred)                      | CDP screencast JPEG on a canvas                    |
| Mouse and touch       | Not visible                                                      | Pointer events; finger drag scrolls, tap clicks    |
| Phone keyboard        | Hidden "Browser keyboard input" element (seen)                   | None: canvas keydown only, no soft keyboard        |
| Sign-in               | Native credential form, secret injected by a service (seen)      | Visitor types into the stream                      |
| Clipboard             | Copy and Paste buttons for the device clipboard (seen)           | Ctrl/Cmd+C, V, X through the Clipboard API         |
| Takeover and handback | Take control pauses agent; Done hands back; conflicts (seen)     | request_control and release_control                |
| Phone viewport        | Not visible                                                      | Fixed 1280x800 page scaled down to the phone width |
| Windows and tabs      | Window list with close (seen)                                    | Tab strip with activate and close                  |
| Reconnect             | Automatic, then a Reconnect button (seen)                        | Automatic with backoff                             |

## What Atrium takes from this

The two gaps that stop a phone visitor from signing in are the keyboard and the viewport. Atrium
now:

1. Puts a visually hidden text field ("Remote keyboard input") over the stream. The worker reports
   where the editable fields of the active page are. When a finger tap lands on one, the viewer
   focuses the hidden field in the same gesture, so iOS and Android open their keyboard (they refuse
   to when focus comes later, after a network round trip). It sets the field's type from the remote
   one, so a password field gets the secure keyboard and no autocorrect. Typed text goes out as
   `insertText`; Enter, Backspace and other named keys go out as key presses; IME text is sent once,
   when composition ends. A tap anywhere else closes the keyboard.
2. Lets the viewer size the remote page. With `fitViewport`, the viewer sends its canvas size and the
   worker resizes the page to it (clamped). A session can also start with a `deviceScaleFactor` of 2,
   so frames stay sharp on a phone screen. The demo turns both on for touch devices.

Two things only showed up on a real phone. iOS follows a tap with a synthesized mousedown that
focuses the canvas and takes the keyboard away, so the viewer cancels `touchend` on the canvas. And
Chromium screencasts at CSS-pixel size even with an emulated scale factor of 2, so the worker also
launches Chromium with `--force-device-scale-factor` when a session asks for one.

Not taken, for now: a native credential form (it needs a credential service the demo does not have),
end-to-end encryption to the worker, and a keyboard button for fields the worker cannot see (inside
iframes or shadow roots).
