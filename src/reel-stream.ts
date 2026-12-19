/** Only files deliberately packaged by the operator under the same-origin reel namespace. */
const REEL_NATIVE = /^\/reels\/[a-zA-Z0-9_-]{1,100}\/native\.mp4$/;
const START_LIMIT = 128 * 1024;
const PART_LIMIT = 256 * 1024;
const MAX_PARTS = 900;
const MANIFEST_LIMIT = 128 * 1024;
type Part = { url: string; bytes: number };
type Manifest = { mimeType: string; start: Part; segments: Part[] };
type MediaConstructor = typeof MediaSource;

export function reelNativePath(url: string, origin: string) {
  try {
    const parsed = new URL(url, origin);
    if (
      parsed.origin === origin &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      REEL_NATIVE.test(parsed.pathname)
    )
      return parsed.pathname;
  } catch {}
  return undefined;
}

export function parseReelManifest(value: unknown): Manifest {
  if (!value || typeof value !== "object") throw Error("Invalid reel manifest");
  const m = value as Record<string, unknown>;
  const part = (x: unknown, pattern: RegExp, limit: number): Part => {
    if (!x || typeof x !== "object") throw Error("Invalid reel part");
    const { url, bytes } = x as Part;
    if (
      typeof url !== "string" ||
      !pattern.test(url) ||
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      bytes > limit
    )
      throw Error("Invalid reel part");
    return { url, bytes };
  };
  if (
    m.version !== 1 ||
    typeof m.mimeType !== "string" ||
    !/^video\/mp4; codecs="avc1\.[0-9a-f]{6}(?:,\s*mp4a\.40\.2)?"$/i.test(
      m.mimeType,
    ) ||
    !Array.isArray(m.segments) ||
    m.segments.length > MAX_PARTS
  )
    throw Error("Invalid reel manifest");
  const segments = m.segments.map((x, i) =>
    part(
      x,
      new RegExp("^segment-" + String(i + 1).padStart(4, "0") + "\\.m4s$"),
      PART_LIMIT,
    ),
  );
  return {
    mimeType: m.mimeType,
    start: part(m.start, /^start\.mp4$/, START_LIMIT),
    segments,
  };
}

function mediaConstructor(): MediaConstructor | undefined {
  return (
    (
      globalThis as typeof globalThis & {
        ManagedMediaSource?: MediaConstructor;
      }
    ).ManagedMediaSource ?? globalThis.MediaSource
  );
}

async function bytes(
  url: string,
  signal: AbortSignal,
  limit: number,
  exact = false,
) {
  const response = await fetch(url, {
    signal,
    redirect: "error",
    credentials: "same-origin",
  });
  if (!response.ok || !response.body) throw Error("Reel bytes unavailable");
  if (Number(response.headers.get("Content-Length")) > limit) {
    await response.body.cancel();
    throw Error("Reel part exceeds budget");
  }
  const reader = response.body.getReader();
  const data = new Uint8Array(limit);
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > limit)
        throw Error("Reel part exceeds budget");
      data.set(value, length);
      length += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (exact && length !== limit) throw Error("Unexpected reel part size");
  return data.slice(0, length).buffer;
}

type Starter = { manifest: Manifest; data: ArrayBuffer };
type Reservation = {
  controller: AbortController;
  ready: boolean;
  work: Promise<Starter>;
};
export class ReelWarmup {
  private entries = new Map<string, Reservation>();
  static available() {
    return !!mediaConstructor();
  }
  requested(path: string) {
    return this.entries.has(path);
  }
  wasReady(path: string) {
    return !!this.entries.get(path)?.ready;
  }
  retain(paths: string[]) {
    for (const [path, entry] of this.entries)
      if (!paths.includes(path)) {
        entry.controller.abort();
        this.entries.delete(path);
      }
  }
  warm(path: string): Promise<Starter> {
    const existing = this.entries.get(path);
    if (existing) return existing.work;
    if (this.entries.size >= 3 || !REEL_NATIVE.test(path))
      return Promise.reject(Error("Reel queue full"));
    const controller = new AbortController();
    const directory = path.slice(0, -"native.mp4".length);
    const signal = AbortSignal.any
      ? AbortSignal.any([controller.signal, AbortSignal.timeout(6000)])
      : controller.signal;
    // The timer remains useful on browsers without AbortSignal.any.
    const timeout = setTimeout(() => controller.abort(), 6000);
    const entry: Reservation = {
      controller,
      ready: false,
      work: Promise.resolve()
        .then(async () => {
          const manifest = parseReelManifest(
            JSON.parse(
              new TextDecoder().decode(
                await bytes(
                  directory + "manifest.json",
                  signal,
                  MANIFEST_LIMIT,
                ),
              ),
            ),
          );
          if (!mediaConstructor()?.isTypeSupported(manifest.mimeType))
            throw Error("Unsupported reel codec");
          const data = await bytes(
            directory + manifest.start.url,
            signal,
            manifest.start.bytes,
            true,
          );
          entry.ready = true;
          return { manifest, data };
        })
        .finally(() => clearTimeout(timeout)),
    };
    this.entries.set(path, entry);
    void entry.work.catch(() => {
      if (this.entries.get(path) === entry) this.entries.delete(path);
    });
    return entry.work;
  }
}

function event(
  target: EventTarget,
  name: string,
  signal: AbortSignal,
  perform?: () => void,
) {
  return new Promise<void>((resolve, reject) => {
    const clean = () => {
      target.removeEventListener(name, ok);
      target.removeEventListener("error", fail);
      signal.removeEventListener("abort", stop);
    };
    const ok = () => {
      clean();
      resolve();
    };
    const fail = () => {
      clean();
      reject(Error("Reel decode failed"));
    };
    const stop = () => {
      clean();
      reject(signal.reason);
    };
    if (signal.aborted) return stop();
    target.addEventListener(name, ok);
    target.addEventListener("error", fail);
    signal.addEventListener("abort", stop, { once: true });
    try {
      perform?.();
    } catch (e) {
      clean();
      reject(e);
    }
  });
}

export function attachReel(
  video: HTMLVideoElement,
  path: string,
  starter: Promise<Starter>,
  onFailure: () => void,
) {
  const Constructor = mediaConstructor();
  if (!Constructor) return;
  const controller = new AbortController();
  const { signal } = controller;
  const source = new Constructor();
  const objectUrl = URL.createObjectURL(source);
  const oldRemote = video.disableRemotePlayback;
  // ManagedMediaSource needs a remote-playback alternative or explicit disable.
  // This pilot uses native playback on fallback and doesn't change third-party video.
  if ("disableRemotePlayback" in video) video.disableRemotePlayback = true;
  const directory = path.slice(0, -"native.mp4".length);
  let timer: ReturnType<typeof setTimeout>;
  const cleanup = () => {
    clearTimeout(timer);
    controller.abort();
    URL.revokeObjectURL(objectUrl);
    video.disableRemotePlayback = oldRemote;
  };
  const failed = () => {
    if (!signal.aborted) {
      cleanup();
      onFailure();
    }
  };
  timer = setTimeout(failed, 6500);
  void (async () => {
    const opened = event(source, "sourceopen", signal, () => {
      video.src = objectUrl;
    });
    const [packed] = await Promise.all([starter, opened]);
    if (signal.aborted) return;
    const buffer = source.addSourceBuffer(packed.manifest.mimeType);
    const append = (data: ArrayBuffer) =>
      event(buffer, "updateend", signal, () => buffer.appendBuffer(data));
    await append(packed.data);
    clearTimeout(timer);
    let at = 0,
      busy = false;
    const pump = async () => {
      if (busy || signal.aborted || source.readyState !== "open") return;
      if (at >= packed.manifest.segments.length) {
        try {
          source.endOfStream();
        } catch {
          failed();
        }
        return;
      }
      // Only the active video uses this path. Keep a little runway; don't preload
      // full skipped clips or race their continuation against the active clip.
      const ahead = buffer.buffered.length
        ? buffer.buffered.end(buffer.buffered.length - 1) - video.currentTime
        : 0;
      if (ahead >= 4) return;
      busy = true;
      try {
        const part = packed.manifest.segments[at++];
        const responseTimer = setTimeout(failed, 8000);
        try {
          await append(
            await bytes(directory + part.url, signal, part.bytes, true),
          );
        } finally {
          clearTimeout(responseTimer);
        }
      } catch {
        failed();
      } finally {
        busy = false;
      }
      void pump();
    };
    for (const name of ["timeupdate", "playing", "waiting", "seeking"])
      video.addEventListener(
        name,
        () => {
          void pump();
        },
        { signal },
      );
    source.addEventListener(
      "startstreaming",
      () => {
        void pump();
      },
      { signal },
    );
    void pump();
  })().catch(failed);
  return cleanup;
}
