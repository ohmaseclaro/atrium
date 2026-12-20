---
"@atriumjs/protocol": minor
"@atriumjs/react": minor
"@atriumjs/worker": minor
---

Native `<select>` lists open in the viewer (new `select_open` and `select_choose` messages), since the screencast never shows them. The viewer reconnects as soon as the network or the tab comes back, drops a connection that has gone silent, and offers Reconnect after it gives up; a viewer that reconnects gets a fresh frame. The phone keyboard keeps a filler character so Backspace, dictation and autofill reach the page, and typed characters arrive as key presses. Copy from the remote browser works in Safari. Passkey requests are turned away on the page a session starts on too. A second connection to a session that is still starting joins it instead of launching another browser.
