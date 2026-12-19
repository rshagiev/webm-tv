const fs = require("node:fs"),
  http = require("node:http"),
  path = require("node:path");
const assert = require("node:assert/strict");
const { chromium, webkit, devices } = require(
  process.env.PLAYWRIGHT_MODULE || "playwright",
);
const pack = process.argv[2];
if (!pack)
  throw Error("Usage: node scripts/benchmark-reels.cjs LOCAL_PACK_DIRECTORY");
const manifest = JSON.parse(
  fs.readFileSync(path.join(pack, "manifest.json"), "utf8"),
);
const mp4 = fs.readFileSync(path.join(pack, manifest.native.url));
const start = fs.readFileSync(path.join(pack, manifest.start.url));
const segments = manifest.segments.map((part) =>
  fs.readFileSync(path.join(pack, part.url)),
);
const requests = [];
const mode = process.env.MODE || "packed";
const latency = Number(process.env.LATENCY_MS ?? 450);
const runs = Number(process.env.RUNS ?? 3);
const server = http
  .createServer((req, res) => {
    const p = new URL(req.url, "http://fixture").pathname;
    const json = (x) => {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify(x));
    };
    const clips = ["base", "a", "b", "c", "d", "e"].map((id) => ({
      id,
      url:
        "http://" +
        req.headers.host +
        (id === "base" || mode === "native"
          ? "/samples/" + id + ".mp4"
          : "/reels/" + id + "/native.mp4"),
      duration: 4,
      board: "test",
      thread: "123",
      post: "123",
      title: "Fixture " + id.toUpperCase(),
      width: 320,
      height: 480,
    }));
    if (p === "/api/system") return json({ public: true });
    if (p.startsWith("/api/clips/"))
      return json({ clip: clips[0], adult: false });
    if (p.startsWith("/api/radio"))
      return json({ clips, pending: false, complete: true });
    if (p.startsWith("/api/")) return json({ boards: [], topics: [] });
    if (p.startsWith("/reels/") || p.startsWith("/samples/")) {
      requests.push(p);
      const name = p.split("/").pop();
      if (name === "manifest.json") return json(manifest);
      if (name.endsWith(".m4s") && mode === "fail")
        return res.writeHead(503).end();
      const data =
        name === "start.mp4"
          ? start
          : name.endsWith(".m4s")
            ? segments[Number(name.match(/\d+/)[0]) - 1]
            : mp4;
      if (!data) return res.writeHead(404).end();
      const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
      const from = r ? +r[1] : 0,
        to = r && r[2] ? Math.min(+r[2], data.length - 1) : data.length - 1;
      return setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(r ? 206 : 200, {
            "content-type": "video/mp4",
            "accept-ranges": "bytes",
            "content-length": 1 + to - from,
            ...(r
              ? { "content-range": `bytes ${from}-${to}/${data.length}` }
              : {}),
          });
          res.end(data.subarray(from, to + 1));
        }
      }, latency);
    }
    const f =
      process.cwd() + "/dist" + (p.startsWith("/assets/") ? p : "/index.html");
    res.setHeader(
      "content-type",
      p.endsWith(".js")
        ? "application/javascript"
        : p.endsWith(".css")
          ? "text/css"
          : "text/html",
    );
    res.end(fs.readFileSync(f));
  })
  .listen(0, "127.0.0.1");
async function main() {
  const engine = process.env.ENGINE === "webkit" ? webkit : chromium;
  const b = await engine.launch({
    executablePath: process.env.BROWSER_EXECUTABLE,
  });
  try {
    for (let i = 0; i < runs; i++) {
      const c = await b.newContext({
        ...devices["iPhone 14"],
        defaultBrowserType:
          process.env.ENGINE === "webkit" ? "webkit" : "chromium",
      });
      const since = requests.length;
      try {
        const p = await c.newPage();
        const errors = [];
        p.on("pageerror", (e) => errors.push(e.message));
        await p.addInitScript(() => {
          localStorage.setItem("webmtv:volume", "0");
          window.ap = () =>
            document.querySelector('video[aria-hidden="false"]');
        });
        await p.goto(
          "http://127.0.0.1:" +
            server.address().port +
            "/watch/test/123/base.mp4",
        );
        await p.waitForFunction(() => window.ap()?.currentTime > 0.15, null, {
          timeout: 8000,
        });
        await p.waitForTimeout(1200);
        const move = () =>
          p.evaluate(() => {
            const player = document.querySelector(
                "[data-testid=player-surface]",
              ),
              r = player.getBoundingClientRect();
            const ev = (type, y) =>
              player.dispatchEvent(
                new PointerEvent(type, {
                  bubbles: true,
                  cancelable: true,
                  isPrimary: true,
                  pointerType: "touch",
                  pointerId: 17,
                  clientX: r.left + r.width / 2,
                  clientY: y,
                }),
              );
            player.setPointerCapture = () => {};
            const y = r.top + r.height * 0.54;
            ev("pointerdown", y);
            ev("pointermove", y - 200);
            ev("pointerup", y - 200);
          });
        await move();
        await p.waitForTimeout(185);
        await move();
        await p.waitForFunction(() => window.ap()?.currentTime > 1.35, null, {
          timeout: 8500,
        });
        const metrics = await p.evaluate(() => ({
          playing: window.ap().src,
          events: performance
            .getEntriesByType("measure")
            .filter((x) => x.name.startsWith("webmtv"))
            .map((x) => [x.name, Math.round(x.duration)]),
          time: window.ap().currentTime,
          background: [...document.querySelectorAll("video")].filter(
            (x) => x !== window.ap() && !x.paused && !x.muted,
          ).length,
          support: !!(window.ManagedMediaSource || window.MediaSource),
        }));
        console.log(
          JSON.stringify({
            mode,
            ...metrics,
            starterBytes: start.length,
            nativeBytes: mp4.length,
            requests: requests.slice(since),
          }),
        );
        assert.equal(metrics.background, 0);
        assert.deepEqual(errors, []);
        if (mode === "packed" && metrics.support) {
          assert.match(metrics.playing, /^blob:/);
          assert.equal(
            metrics.events.filter(([n]) => n.endsWith("starter")).length,
            2,
          );
        }
        if (mode === "fail") {
          assert.doesNotMatch(metrics.playing, /^blob:/);
          assert.ok(requests.slice(since).some((x) => x.endsWith(".m4s")));
        }
      } finally {
        await c.close();
      }
    }
  } finally {
    await b.close();
    server.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
