/* global window, URL, CanvasRenderingContext2D, HTMLImageElement */
// Injected into the viewer page by bench/run.ts. Records, on one clock (Date.now):
// every frame's arrival and size, every canvas draw, and the probe colour each draw shows.
(() => {
  const m = {
    frames: [],
    draws: [],
    downs: [],
    keys: [],
    sent: 0,
    armed: false,
    probe: [100, 100],
  };
  window.__m = m;
  const bySize = new Map();
  const byUrl = new Map();
  const byBitmap = new WeakMap();
  let header = null;

  const OrigWS = window.WebSocket;
  window.WebSocket = class extends OrigWS {
    constructor(...a) {
      super(...a);
      this.addEventListener("message", (ev) => {
        const t = Date.now();
        if (typeof ev.data === "string") {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.t === "frame") header = msg;
          } catch {
            /* not JSON */
          }
          return;
        }
        const size = ev.data.byteLength ?? ev.data.size;
        const rec = { t, size, ts: header?.ts, seq: header?.seq, drawn: false };
        m.frames.push(rec);
        bySize.set(size, rec);
      });
    }
    send(d) {
      m.sent += 1;
      if (typeof d === "string" && d.includes("frame_ack")) m.acks = (m.acks ?? 0) + 1;
      return super.send(d);
    }
  };

  const origUrl = URL.createObjectURL;
  URL.createObjectURL = function (blob) {
    const u = origUrl.call(URL, blob);
    if (blob && blob.size) byUrl.set(u, bySize.get(blob.size));
    return u;
  };
  const origCib = window.createImageBitmap;
  window.createImageBitmap = async function (src, ...rest) {
    const bmp = await origCib.call(window, src, ...rest);
    const rec = src && src.size ? bySize.get(src.size) : undefined;
    if (rec) byBitmap.set(bmp, rec);
    return bmp;
  };

  const origDraw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (img, ...rest) {
    const r = origDraw.call(this, img, ...rest);
    const rec = img instanceof HTMLImageElement ? byUrl.get(img.src) : byBitmap.get(img);
    if (rec) rec.drawn = true;
    const d = { t: Date.now(), seq: rec?.seq, color: null };
    if (m.armed) {
      const sx = this.canvas.width / 1280;
      const px = this.getImageData(m.probe[0] * sx, m.probe[1] * sx, 1, 1).data;
      d.color = [px[0], px[1], px[2]];
    }
    m.draws.push(d);
    return r;
  };

  window.addEventListener("pointerdown", () => m.downs.push(Date.now()), true);
  window.addEventListener("keydown", (e) => m.keys.push({ t: Date.now(), key: e.key }), true);
})();
