import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReelManifest, reelNativePath } from "../src/reel-stream";

const origin = "https://tv.example";
const native = "/reels/build-0001/native.mp4";
const good = {
  version: 1,
  mimeType: 'video/mp4; codecs="avc1.42c01e,mp4a.40.2"',
  start: { url: "start.mp4", bytes: 32768 },
  segments: [{ url: "segment-0001.m4s", bytes: 65536 }],
};
test("packaged playback is limited to exact, same-origin immutable path namespace", () => {
  assert.equal(reelNativePath(native, origin), native);
  assert.equal(reelNativePath(origin + native, origin), native);
  for (const candidate of [
    "/clips/v.mp4",
    "https://2ch.hk/b/src/1/a.mp4",
    "//evil.example" + native,
    native + "?token=123",
    native + "#t=2",
    "/reels/a/b/native.mp4",
    "https://u@tv.example" + native,
  ])
    assert.equal(reelNativePath(candidate, origin), undefined);
});
test("manifest accepts bounded ordered files, not paths, URLs or unsafe sizes", () => {
  assert.deepEqual(parseReelManifest(good).segments, good.segments);
  assert.equal(
    parseReelManifest({ ...good, mimeType: 'video/mp4; codecs="avc1.42c01e"' })
      .mimeType,
    'video/mp4; codecs="avc1.42c01e"',
  );
  for (const candidate of [
    { ...good, start: { url: "../start.mp4", bytes: 1 } },
    { ...good, start: { url: "start.mp4", bytes: 131073 } },
    {
      ...good,
      segments: [{ url: "https://another.example/segment-0001.m4s", bytes: 1 }],
    },
    { ...good, segments: [{ url: "segment-0002.m4s", bytes: 1 }] },
    { ...good, segments: [{ url: "segment-0001.m4s", bytes: -1 }] },
    { ...good, segments: [{ url: "segment-0001.m4s", bytes: 786433 }] },
    { ...good, mimeType: 'video/mp4; codecs="bad"' },
  ])
    assert.throws(() => parseReelManifest(candidate));
});
