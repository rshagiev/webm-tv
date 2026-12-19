import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/pack-reel.mjs", import.meta.url));

const hasFfmpeg =
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0;

function probe(file: string, entries: string, args: string[] = []) {
  return JSON.parse(execFileSync("ffprobe", [
    "-v", "error", ...args, "-show_entries", entries, "-of", "json", file
  ], { encoding: "utf8" }));
}

test("reel pack refuses to fetch URLs or package unconfirmed media", () => {
  for (const args of [
    ["input.mp4", "."],
    ["--confirm-distribution-rights", "https://example.com/input.mp4", "."],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /confirm-distribution-rights|local MP4 or WebM/);
  }
});

test("reel pack publishes an independent startup, ordered fragments and a native fallback", {
  skip: !hasFfmpeg && "optional offline ffmpeg/ffprobe not installed",
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "webmtv-reel-"));
  try {
    const input = join(temp, "synthetic.mp4");
    const out = join(temp, "reels");
    execFileSync("ffmpeg", [
      "-nostdin", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=128x224:rate=30:duration=2.24",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2.24",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", input
    ]);

    const pack = (source = input) => execFileSync(process.execPath, [
      script, "--confirm-distribution-rights", source, out
    ], { encoding: "utf8" }).trim();

    const manifestFile = pack();
    assert.match(manifestFile, /[\da-f]{64}[\\/]manifest\.json$/i);
    assert.equal(pack(), manifestFile, "same asset bytes reuse their immutable path");

    const directory = join(manifestFile, "..");
    const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
    assert.equal(manifest.version, 1);
    assert.match(manifest.mimeType, /^video\/mp4; codecs="avc1\.[\da-f]{6},mp4a\.40\.2"$/i);
    assert.equal(manifest.segments.length, 2);
    assert.ok(manifest.start.bytes <= 128 * 1024);
    assert.ok(manifest.segments.every((segment: { bytes: number }) => segment.bytes <= 256 * 1024));
    assert.deepEqual((await readdir(directory)).sort(), [
      "manifest.json", "native.mp4", "segment-0001.m4s", "segment-0002.m4s", "start.mp4"
    ]);

    const startup = join(directory, manifest.start.url);
    const allAssets = [manifest.start, ...manifest.segments, manifest.native];
    for (const asset of allAssets) assert.equal((await stat(join(directory, asset.url))).size, asset.bytes);
    const packetReport = probe(startup, "packet=flags,dts_time", ["-select_streams", "v:0", "-show_packets"]);
    assert.match(packetReport.packets[0].flags, /K/);
    assert.ok(packetReport.packets.length <= 24);
    assert.equal(Number(packetReport.packets[0].dts_time), 0);
    const fragments = [];
    for (const asset of [manifest.start, ...manifest.segments]) fragments.push(await readFile(join(directory, asset.url)));
    const full = join(temp, "joined.mp4");
    await writeFile(full, Buffer.concat(fragments));
    const native = join(directory, manifest.native.url);
    const nativeBytes = await readFile(native);
    assert.ok(nativeBytes.indexOf("moov") < nativeBytes.indexOf("mdat"), "native fallback is faststart");
    assert.deepEqual(probe(full, "stream=codec_name").streams, probe(native, "stream=codec_name").streams);
    for (const file of [startup, full, native]) {
      execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
    }

    const silent = join(temp, "silent.mp4");
    execFileSync("ffmpeg", [
      "-nostdin", "-v", "error", "-i", input, "-an", "-t", "0.3", "-c", "copy", silent
    ]);
    const silentManifest = JSON.parse(await readFile(pack(silent), "utf8"));
    assert.match(silentManifest.mimeType, /^video\/mp4; codecs="avc1\.[\da-f]{6}"$/i);
    assert.deepEqual(silentManifest.segments, []);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
