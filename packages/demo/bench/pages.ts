const PROBE_COLORS = ["#ff0000", "#00ff00", "#0000ff", "#ffff00", "#ff00ff", "#00ffff"];

const probeScript = `
const colors = ${JSON.stringify(PROBE_COLORS)};
let n = 0;
const probe = document.getElementById("probe");
function mark(type) {
  n += 1;
  probe.style.background = colors[n % colors.length];
  navigator.sendBeacon("/bench/log", JSON.stringify({ type, n, t: Date.now() }));
}
`;

/** Fixed page the worker opens: a probe square that changes colour on every click and keystroke. */
export const testPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>bench</title>
<style>
  body { margin: 0; font: 16px/1.4 system-ui, sans-serif; background: #fff; }
  #probe { position: fixed; left: 0; top: 0; width: 200px; height: 200px; background: #000; }
  #target { position: absolute; left: 300px; top: 40px; width: 800px; height: 300px; background: #eee; }
  textarea { position: absolute; left: 300px; top: 400px; width: 800px; height: 200px; font-size: 20px; }
  .row { position: absolute; left: 300px; width: 900px; }
</style></head>
<body>
<div id="probe"></div>
<div id="target">click target</div>
<textarea id="ta"></textarea>
<div class="row" style="top:620px;font-size:13px">${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(30)}</div>
<script>${probeScript}
document.getElementById("target").addEventListener("mousedown", () => mark("click"));
document.getElementById("ta").addEventListener("input", () => mark("key"));
if (location.search.includes("busy")) {
  const row = document.querySelector(".row");
  const words = row.textContent.split(" ");
  (function spin(t) {
    row.textContent = words.map((w, i) => ((i + Math.floor(t / 16)) % 7 ? w : w.toUpperCase())).join(" ");
    row.style.transform = "translateX(" + Math.sin(t / 300) * 40 + "px)";
    requestAnimationFrame(spin);
  })(0);
}
</script>
</body></html>`;

/** Tall page with dense text, for scroll smoothness. */
export const scrollPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>scroll</title>
<style>body { margin: 0 40px; font: 15px/1.5 Georgia, serif; } h2 { color: #345; }
.band:nth-child(odd) { background: #f3f6fa; }</style></head>
<body>${Array.from(
  { length: 120 },
  (_, i) =>
    `<div class="band"><h2>Section ${i + 1}</h2><p>${"The quick brown fox jumps over the lazy dog. ".repeat(14)}</p></div>`,
).join("")}</body></html>`;

/** Page that never stops changing, for worker CPU and frame rate under load. */
export const animPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>anim</title>
<style>body { margin: 0; font: 15px system-ui; }
.box { position: absolute; width: 120px; height: 120px; border-radius: 12px; }</style></head>
<body><div id="c"></div><script>
const c = document.getElementById("c");
const boxes = Array.from({ length: 40 }, (_, i) => {
  const d = document.createElement("div");
  d.className = "box";
  d.style.background = "hsl(" + i * 9 + ",70%,55%)";
  d.textContent = "box " + i;
  c.appendChild(d);
  return d;
});
function tick(t) {
  boxes.forEach((b, i) => {
    b.style.left = 600 + Math.sin(t / 700 + i) * 500 + "px";
    b.style.top = 360 + Math.cos(t / 900 + i * 1.3) * 300 + "px";
  });
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
</script></body></html>`;

export { PROBE_COLORS };
