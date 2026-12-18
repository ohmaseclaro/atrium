---
"@atriumjs/protocol": minor
"@atriumjs/core": minor
"@atriumjs/worker": minor
"@atriumjs/react": minor
---

Phones can type into the remote page and get a page their size.

- The viewer puts a hidden text field over the stream. On touch screens the worker reports where the page's text fields are (`watch_editables` / `editables`), and a tap on one focuses the hidden field inside the tap, so the phone opens its keyboard. Text goes out as `insertText`, Enter and Backspace as key presses, and a password field gets the secure keyboard.
- `RemoteBrowser` has a `fitViewport` prop: the viewer sends its stream area as `resize` and the worker resizes every tab to it (clamped).
- `POST /sessions` accepts `deviceScaleFactor` (1 to 3) so phone frames stay sharp.
- The worker inserts only the final text of an IME composition, and runs viewer input in arrival order.
