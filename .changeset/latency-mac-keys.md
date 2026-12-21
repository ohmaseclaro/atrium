---
"@atriumjs/protocol": minor
"@atriumjs/core": patch
"@atriumjs/react": minor
"@atriumjs/worker": minor
---

Frames no longer pile up on a slow link. The viewer acks each frame it draws (new `frame_ack`, offered by `hello.frameAcks`) and decodes off the main thread, skipping frames that arrive mid-decode; the worker keeps at most 5 frames in flight, sends smaller frames while the queue grows, and a sharp still once the page stops changing. Frame acks do not count as idle-TTL activity. On a Mac viewer, Command shortcuts act as Control on the remote Linux browser (A, Z, Shift+Z, F, B, I, K, Enter, click for a new tab), Command and Option arrows and Backspace move and delete by line, document and word, and browser shortcuts like Command+T or Command+W stay with the local browser. Double and triple clicks select a word and a line.
