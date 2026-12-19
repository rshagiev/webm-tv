import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get } from "node:http";
import Fastify from "fastify";
import { registerMedia } from "../server/media.js";
import { playbackUrl } from "../shared/media.js";

test("media streams range bytes with server credentials and rejects unsafe redirects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webmtv-media-"));
  const oldFile = process.env.SOURCE_USERCODE_FILE;
  process.env.SOURCE_USERCODE_FILE = join(dir, "session");
  await writeFile(process.env.SOURCE_USERCODE_FILE, "test-private-session");
  const oldFetch = globalThis.fetch;
  const app = Fastify();
  registerMedia(app);
  let calls = 0;
  let mode = "video";
  globalThis.fetch = async (_url, init) => {
    calls++;
    const headers = new Headers(init?.headers);
    if (!headers.get("Cookie")) {
      assert.equal(init?.method, "HEAD");
      return new Response(null, { status: 500 });
    }
    assert.equal(headers.get("Cookie"), "usercode_auth=test-private-session");
    assert.equal(init?.redirect, "manual");
    if (mode === "redirect")
      return new Response(null, {
        status: 302,
        headers: { Location: "https://attacker.example/hc/src/123/456.mp4" },
      });
    if (mode === "html")
      return new Response("blocked", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    if (mode === "416")
      return new Response(null, {
        status: 416,
        headers: { "content-range": "bytes */100" },
      });
    assert.equal(headers.get("Range"), "bytes=0-3");
    return new Response(
      init?.method === "HEAD" ? null : new Uint8Array([1, 2, 3, 4]),
      {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-length": "4",
          "content-range": "bytes 0-3/100",
          "set-cookie": "secret=upstream",
        },
      },
    );
  };
  try {
    const url = "/api/media/hc/src/123/456.mp4";
    assert.equal(playbackUrl("https://2ch.hk/hc/src/123/456.mp4"), url);
    const result = await app.inject({
      url,
      headers: { range: "bytes=0-3", cookie: "client-secret=do-not-forward" },
    });
    assert.equal(result.statusCode, 206);
    assert.deepEqual([...result.rawPayload], [1, 2, 3, 4]);
    assert.equal(result.headers["content-range"], "bytes 0-3/100");
    assert.equal(result.headers["set-cookie"], undefined);
    assert.equal(result.headers["cache-control"], "private, no-store");
    const head = await app.inject({
      method: "HEAD",
      url,
      headers: { range: "bytes=0-3" },
    });
    assert.equal(head.statusCode, 206);
    assert.equal(head.body, "");
    const before = calls;
    assert.equal(
      (await app.inject({ url, headers: { range: "bytes=0-1,5-6" } }))
        .statusCode,
      416,
    );
    assert.equal(
      (await app.inject({ url: "/api/media/hc/catalog.json" })).statusCode,
      400,
    );
    assert.equal(calls, before);
    mode = "redirect";
    assert.equal((await app.inject({ url })).statusCode, 502);
    assert.equal(calls, before + 1);
    mode = "html";
    assert.equal((await app.inject({ url })).statusCode, 502);
    mode = "416";
    const unsatisfied = await app.inject({ url });
    assert.equal(unsatisfied.statusCode, 416);
    assert.equal(unsatisfied.headers["content-range"], "bytes */100");
  } finally {
    await app.close();
    globalThis.fetch = oldFetch;
    if (oldFile === undefined) delete process.env.SOURCE_USERCODE_FILE;
    else process.env.SOURCE_USERCODE_FILE = oldFile;
    await rm(dir, { recursive: true, force: true });
  }
});

test("open media redirects without credentials; six active streams per IP leave capacity for others", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webmtv-limits-"));
  const previous = process.env.SOURCE_USERCODE_FILE;
  process.env.SOURCE_USERCODE_FILE = join(dir, "cookie");
  await writeFile(process.env.SOURCE_USERCODE_FILE, "test-session");
  const oldFetch = globalThis.fetch;
  const app = Fastify();
  registerMedia(app);
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let ready!: () => void;
  const six = new Promise<void>((resolve) => {
    ready = resolve;
  });
  globalThis.fetch = async (url, init) => {
    const cookie = new Headers(init?.headers).get("Cookie");
    if (String(url).includes("/open.mp4")) {
      assert.equal(cookie, null);
      return new Response(null, { headers: { "content-type": "video/mp4" } });
    }
    if (!cookie) return new Response(null, { status: 500 });
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          streams.push(controller);
          if (streams.length === 6) ready();
        },
      }),
      { headers: { "content-type": "video/mp4" } },
    );
  };
  try {
    assert.equal(
      (await app.inject({ url: "/api/media/b/src/1/open.mp4" })).statusCode,
      302,
    );
    const first = Array.from({ length: 6 }, (_, i) =>
      app.inject({
        url: `/api/media/hc/src/1/${i}.mp4`,
        remoteAddress: "127.0.0.2",
      }),
    );
    await six;
    assert.equal(
      (
        await app.inject({
          url: "/api/media/hc/src/1/7.mp4",
          remoteAddress: "127.0.0.2",
        })
      ).statusCode,
      429,
    );
    const other = app.inject({
      url: "/api/media/hc/src/1/8.mp4",
      remoteAddress: "127.0.0.3",
    });
    // Close the first user's streams, then the independently accepted other stream.
    for (const controller of streams.slice(0, 6)) controller.close();
    await Promise.all(first);
    while (streams.length < 7)
      await new Promise((resolve) => setImmediate(resolve));
    streams[6].close();
    assert.equal((await other).statusCode, 200);
  } finally {
    await app.close();
    globalThis.fetch = oldFetch;
    if (previous === undefined) delete process.env.SOURCE_USERCODE_FILE;
    else process.env.SOURCE_USERCODE_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent media requests share only the anonymous HEAD, including cold protected paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webmtv-singleflight-"));
  const oldFile = process.env.SOURCE_USERCODE_FILE;
  process.env.SOURCE_USERCODE_FILE = join(dir, "session");
  await writeFile(process.env.SOURCE_USERCODE_FILE, "test-private-session");
  const oldFetch = globalThis.fetch;
  const app = Fastify();
  registerMedia(app);
  const anonymous: string[] = [];
  const authenticatedRanges: (string | null)[] = [];
  let release!: () => void;
  let gate: Promise<void>;
  function hold() {
    gate = new Promise((resolve) => {
      release = resolve;
    });
  }
  hold();
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.get("Cookie")) {
      assert.equal(init?.method, "HEAD");
      assert.equal(headers.get("Range"), null);
      anonymous.push(String(url));
      await gate;
      return String(url).endsWith("protected.mp4")
        ? new Response(null, { status: 403 })
        : new Response(null, { headers: { "content-type": "video/mp4" } });
    }
    assert.equal(headers.get("Cookie"), "usercode_auth=test-private-session");
    authenticatedRanges.push(headers.get("Range"));
    return new Response(new Uint8Array([42]), {
      status: 206,
      headers: { "content-type": "video/mp4", "content-length": "1" },
    });
  };
  const path = "/api/media/b/src/1/";
  try {
    for (const [file, accepted] of [
      ["public.mp4", 302],
      ["protected.mp4", 206],
    ] as const) {
      hold();
      const before = anonymous.length;
      const batch = Array.from({ length: 7 }, (_, i) =>
        app.inject({
          url: path + file,
          headers: { range: `bytes=${i}-${i}` },
        }),
      );
      // The first completed request must be the one denied admission while
      // six are awaiting the upstream. No wall-clock delay to guess overlap.
      const first = await Promise.race(batch);
      assert.equal(first.statusCode, 429);
      const during = anonymous.length;
      release();
      const responses = await Promise.all(batch);
      assert.equal(during - before, 1);
      assert.equal(anonymous.length - before, 1);
      assert.equal(
        responses.filter((r) => r.statusCode === accepted).length,
        6,
      );
      if (accepted === 302) {
        for (const response of responses.filter((r) => r.statusCode === 302)) {
          assert.match(
            response.headers.location as string,
            /\/b\/src\/1\/public\.mp4$/,
          );
          assert.equal(response.headers["cache-control"], "private, no-store");
        }
        assert.equal(authenticatedRanges.length, 0);
        const warm = await app.inject({ url: path + file, method: "HEAD" });
        assert.equal(warm.statusCode, 302);
        assert.equal(anonymous.length - before, 1);
      }
    }
    assert.equal(authenticatedRanges.length, 6);
    assert.equal(new Set(authenticatedRanges).size, 6);
  } finally {
    release();
    await app.close();
    globalThis.fetch = oldFetch;
    if (oldFile === undefined) delete process.env.SOURCE_USERCODE_FILE;
    else process.env.SOURCE_USERCODE_FILE = oldFile;
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  "disconnecting one viewer leaves shared HEAD alive; the last disconnect cancels it",
  { timeout: 5000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmtv-probe-disconnect-"));
    const oldFile = process.env.SOURCE_USERCODE_FILE;
    process.env.SOURCE_USERCODE_FILE = join(dir, "session");
    await writeFile(process.env.SOURCE_USERCODE_FILE, "test-private-session");
    const oldFetch = globalThis.fetch;
    const app = Fastify({ forceCloseConnections: true });
    let closed!: () => void;
    app.addHook("onRequest", (req, reply, done) => {
      if (req.headers["x-close-observer"]) reply.raw.once("close", closed);
      done();
    });
    registerMedia(app);
    const started: AbortSignal[] = [];
    let onStart!: (signal: AbortSignal) => void;
    let succeed!: () => void;
    globalThis.fetch = async (_url, init) => {
      assert.equal(new Headers(init?.headers).get("Cookie"), null);
      const signal = init?.signal;
      assert.ok(signal);
      return new Promise<Response>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
        succeed = () =>
          resolve(
            new Response(null, { headers: { "content-type": "video/mp4" } }),
          );
        started.push(signal);
        onStart(signal);
      });
    };
    function client(origin: string, url: string) {
      const ended = new Promise<void>((resolve) => {
        closed = resolve;
      });
      const waiting = new Promise<AbortSignal>((resolve) => {
        onStart = resolve;
      });
      const request = get(origin + url, {
        headers: { "x-close-observer": "yes" },
      });
      request.on("error", () => {});
      return { request, ended, waiting };
    }
    try {
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const publicPath = "/api/media/b/src/1/shared.mp4";
      const lead = client(origin, publicPath);
      const sharedSignal = await lead.waiting;
      const batch = Array.from({ length: 6 }, () =>
        app.inject({ url: publicPath }),
      );
      const first = await Promise.race(batch);
      assert.equal(first.statusCode, 429);
      lead.request.destroy();
      await lead.ended;
      assert.equal(sharedSignal.aborted, false);
      assert.equal(started.length, 1);
      succeed();
      const results = await Promise.all(batch);
      assert.equal(results.filter((r) => r.statusCode === 302).length, 5);

      const retryPath = "/api/media/b/src/1/retry.mp4";
      const sole = client(origin, retryPath);
      const soleSignal = await sole.waiting;
      const stopped = new Promise<void>((resolve) => {
        soleSignal.addEventListener("abort", () => resolve(), { once: true });
      });
      sole.request.destroy();
      await sole.ended;
      await stopped;

      const retried = new Promise<AbortSignal>((resolve) => {
        onStart = resolve;
      });
      const retry = app.inject({ url: retryPath });
      const retrySignal = await retried;
      assert.notEqual(retrySignal, soleSignal);
      succeed();
      assert.equal((await retry).statusCode, 302);
    } finally {
      succeed?.();
      await app.close();
      globalThis.fetch = oldFetch;
      if (oldFile === undefined) delete process.env.SOURCE_USERCODE_FILE;
      else process.env.SOURCE_USERCODE_FILE = oldFile;
      await rm(dir, { recursive: true, force: true });
    }
  },
);
