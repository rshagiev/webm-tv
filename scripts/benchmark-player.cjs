const [baselineDist, candidateDist, clipPath] = process.argv.slice(2, 5);
if (!baselineDist || !candidateDist || !clipPath) {
  console.error(
    "Usage: node scripts/benchmark-player.cjs BASELINE_DIST CANDIDATE_DIST TEST_MP4 [--mute] [--wide] [--rapid]",
  );
  process.exit(2);
}
const { webkit, devices } = require(
  process.env.PLAYWRIGHT_MODULE || "playwright",
);
const assert = require("node:assert/strict"),
  http = require("node:http"),
  fs = require("node:fs"),
  path = require("node:path");
const media = fs.readFileSync(clipPath);
const files = ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => ({
  id,
  url: "/samples/" + id + ".mp4",
  duration: 25,
  board: "test",
  thread: "123",
  post: "123",
  title: "Fixture " + id.toUpperCase(),
  width: 320,
  height: 480,
}));
const served = [baselineDist, candidateDist].map((dist) =>
  http
    .createServer(async (req, res) => {
      const url = new URL(req.url, "http://fixture"),
        p = url.pathname;
      const localFiles = files.map((x) => ({
        ...x,
        url: new URL(x.url, "http://" + req.headers.host).href,
      }));
      const json = (data) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(data));
      };
      if (p.startsWith("/samples/")) {
        const m = String(req.headers.range || "").match(/^bytes=(\d+)-(\d*)$/);
        const from = m ? +m[1] : 0,
          to = m && m[2] ? Math.min(+m[2], media.length - 1) : media.length - 1;
        await new Promise((x) => setTimeout(x, 450));
        if (res.destroyed) return;
        res.writeHead(m ? 206 : 200, {
          "Content-Type": "video/mp4",
          "Accept-Ranges": "bytes",
          "Content-Length": 1 + to - from,
          ...(m
            ? { "Content-Range": `bytes ${from}-${to}/${media.length}` }
            : {}),
        });
        return res.end(media.subarray(from, to + 1));
      }
      if (p === "/api/system") return json({ public: true });
      if (p.startsWith("/api/clips/"))
        return json({ clip: localFiles[0], adult: false });
      if (p.startsWith("/api/radio"))
        return json({ clips: localFiles, pending: false, complete: true });
      if (p.startsWith("/api/")) return json({ boards: [], topics: [] });
      const f = path.join(
        dist,
        p.startsWith("/assets/") ? p.slice(1) : "index.html",
      );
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
    .listen(0, "127.0.0.1"),
);
async function main() {
  const b = await webkit.launch({
    executablePath: process.env.WEBKIT_EXECUTABLE,
  });
  const modes = process.argv.includes("--wide") ? [false] : [true, false];
  try {
    for (const mode of modes)
      for (const [i, s] of served.entries()) {
        const results = [];
        for (let run = 0; run < 3; run++) {
          const c = await b.newContext({
            ...devices["iPhone 14"],
            viewport: { width: 393, height: 852 },
          });
          const p = await c.newPage();
          const errors = [];
          p.on("pageerror", (e) => errors.push(e.message));
          await p.addInitScript(
            ({ mode, muted }) => {
              if (muted) localStorage.setItem("webmtv:volume", "0");
              const orig = Object.getOwnPropertyDescriptor(
                HTMLMediaElement.prototype,
                "buffered",
              );
              // Controlled healthy but shallow active buffer; all decode, HTTP Range and rendering remain real.
              if (mode)
                Object.defineProperty(HTMLMediaElement.prototype, "buffered", {
                  configurable: true,
                  get() {
                    const buf = orig.get.call(this);
                    if (
                      buf.length &&
                      this.readyState >= 3 &&
                      this.getAttribute("aria-hidden") === "false"
                    ) {
                      return {
                        length: 1,
                        start: () => Math.max(0, this.currentTime - 0.05),
                        end: () => this.currentTime + 1.6,
                      };
                    }
                    return buf;
                  },
                });
              window.ap = () =>
                document.querySelector('video[aria-hidden="false"]');
              window.draws = 0;
              const origDraw = CanvasRenderingContext2D.prototype.drawImage;
              CanvasRenderingContext2D.prototype.drawImage = function (
                ...args
              ) {
                if (args[0] instanceof HTMLVideoElement) window.draws++;
                return origDraw.apply(this, args);
              };
              window.nextTouch = async (dir, wait = true) => {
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
                // synthetic pointer dispatch cannot acquire capture, but it follows the actual React gesture handlers.
                player.setPointerCapture = () => {};
                const prev = window.ap(),
                  src = prev.getAttribute("src");
                let y = r.top + r.height * 0.54;
                ev("pointerdown", y);
                y += dir * Math.min(200, r.height * 0.37);
                ev("pointermove", y);
                const start = performance.now();
                ev("pointerup", y);
                await Promise.resolve();
                const v = window.ap();
                if (v === prev || v.getAttribute("src") === src)
                  throw Error("gesture did not switch: " + src);
                if (!wait) return;
                const first = await new Promise((ok, no) => {
                  const timer = setTimeout(
                    () =>
                      no(
                        Error(
                          "no rendered frame " +
                            v.src +
                            " ready=" +
                            v.readyState,
                        ),
                      ),
                    7000,
                  );
                  v.requestVideoFrameCallback((now) => {
                    clearTimeout(timer);
                    ok(now - start);
                  });
                });
                const layers = [...document.querySelectorAll("video")];
                if (layers.some((x) => x !== v && !x.paused && !x.muted))
                  throw Error("old video is audible");
                return first;
              };
            },
            { mode, muted: process.argv.includes("--mute") },
          );
          await p.goto(
            "http://127.0.0.1:" + s.address().port + "/watch/test/123/a.mp4",
          );
          await p
            .waitForFunction(
              () => window.ap()?.readyState >= 3 && !window.ap().paused,
              {},
              { timeout: 9000 },
            )
            .catch(async (e) => {
              console.log(
                await p.locator("[data-testid=player-surface]").innerText(),
              );
              throw e;
            });
          const rapid = process.argv.includes("--rapid");
          await p.waitForTimeout(rapid ? 3400 : 1000);
          const warm = await p
            .locator('video[aria-hidden="true"]')
            .evaluateAll(
              (videos) =>
                videos.filter((v) => v.hasAttribute("src") && v.readyState >= 3)
                  .length,
            );
          const wait = await p.evaluate(
            (rapid) => window.nextTouch(-1, !rapid),
            rapid,
          );
          if (!rapid) results.push(Math.round(wait));
          await p.waitForTimeout(rapid ? 185 : 850);
          const second = await p.evaluate(() => window.nextTouch(-1));
          results.push(Math.round(second));
          await p.waitForTimeout(240);
          await p.evaluate(() => window.nextTouch(1));
          await p.waitForTimeout(250);
          assert.deepEqual(errors, []);
          console.log({
            variant: i ? "after" : "before",
            mode,
            run,
            first: wait?.toFixed(1),
            warm,
            second: second.toFixed(1),
            canvas: await p.evaluate(() => window.draws),
          });
          await c.close();
        }
        results.sort((a, b) => a - b);
        console.log(
          "RESULT",
          i ? "after" : "before",
          "shallow",
          mode,
          "median",
          (results[Math.floor((results.length - 1) / 2)] +
            results[Math.floor(results.length / 2)]) /
            2,
          "samples",
          results,
        );
      }
  } finally {
    await b.close();
    for (const s of served) s.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
