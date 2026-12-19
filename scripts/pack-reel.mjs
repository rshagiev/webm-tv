#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const START_MAX = 128 * 1024;
export const SEGMENT_MAX = 256 * 1024;
export const MAX_SEGMENTS = 900;

function run(command, args) {
  return execFileSync(command, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true });
}

function transcode(input, output) {
  // Local container inputs only, not playlists, protocols, or external ingest.
  run("ffmpeg", [
    "-nostdin", "-v", "error", "-filter_threads", "1", "-protocol_whitelist", "file",
    "-format_whitelist", "mov,matroska,webm", "-i", input,
    "-map", "0:V:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1",
    "-vf", "scale=w='min(iw,720)':h='min(ih,1280)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30,setsar=1",
    "-c:v", "libx264", "-threads:v", "1", "-preset", "medium", "-profile:v", "baseline", "-level:v", "3.1",
    "-pix_fmt", "yuv420p", "-b:v", "600k", "-maxrate", "760k", "-bufsize", "300k",
    "-g", "24", "-keyint_min", "24", "-sc_threshold", "0", "-flags", "+cgop",
    "-c:a", "aac", "-profile:a", "aac_low", "-b:a", "96k", "-ar", "48000", "-ac", "2",
    "-movflags", "+empty_moov+default_base_moof+frag_keyframe", "-f", "mp4", output
  ]);
}

function getMimeType(file) {
  const { streams } = JSON.parse(run("ffprobe", [
    "-v", "error", "-show_data", "-show_entries", "stream=codec_type,codec_name,extradata",
    "-of", "json", file
  ]));
  const video = streams.find((s) => s.codec_type === "video" && s.codec_name === "h264");
  const avc = video?.extradata?.match(/00000000: 01([\da-f]{2}) ([\da-f]{4})/i);
  if (!avc) throw new Error("Cannot determine H.264 profile/level from the generated MP4");
  const audio = streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac");
  return `video/mp4; codecs="avc1.${avc[1]}${avc[2]}${audio ? ",mp4a.40.2" : ""}"`;
}

async function readExact(file, length, offset) {
  const bytes = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(bytes, done, length - done, offset + done);
    if (!bytesRead) throw new Error("Truncated MP4");
    done += bytesRead;
  }
  return bytes;
}

async function split(fileName, target) {
  const file = await open(fileName);
  try {
    const { size } = await file.stat();
    const segments = [];
    let start;
    let offset = 0;
    let pendingMoof = null;
    let seenMoov = false;
    while (offset < size) {
      const header = await readExact(file, 8, offset);
      const kind = header.toString("ascii", 4, 8);
      let length = header.readUInt32BE(0);
      if (length === 1) length = Number((await readExact(file, 8, offset + 8)).readBigUInt64BE());
      else if (length === 0) length = size - offset;
      if (!Number.isSafeInteger(length) || length < (header.readUInt32BE(0) === 1 ? 16 : 8) || length > size - offset) {
        throw new Error("Malformed MP4 box");
      }
      const end = offset + length;
      if (kind === "moov") seenMoov = true;
      if (kind === "moof") {
        if (pendingMoof !== null || !seenMoov) throw new Error("Unexpected MP4 fragment");
        pendingMoof = offset;
      } else if (kind === "mdat") {
        if (pendingMoof === null) throw new Error("Unfragmented MP4 media data");
        const from = start ? pendingMoof : 0;
        const bytes = end - from;
        if (bytes > (start ? SEGMENT_MAX : START_MAX)) throw new Error("Generated media exceeds the bounded fragment budget");
        if (segments.length >= MAX_SEGMENTS) throw new Error("Too many continuation segments");
        const url = start ? `segment-${String(segments.length + 1).padStart(4, "0")}.m4s` : "start.mp4";
        await writeFile(join(target, url), await readExact(file, bytes, from));
        if (start) segments.push({ url, bytes });
        else start = { url, bytes };
        pendingMoof = null;
      } else if (pendingMoof !== null) {
        throw new Error("Unexpected box inside MP4 fragment");
      }
      offset = end;
    }
    if (!start || pendingMoof !== null) throw new Error("Missing complete MP4 startup fragment");
    return { start, segments };
  } finally {
    await file.close();
  }
}

async function assetId(dir, manifest) {
  const hash = createHash("sha256").update(JSON.stringify(manifest) + "\n");
  for (const { url } of [manifest.start, ...manifest.segments, manifest.native]) {
    for await (const chunk of createReadStream(join(dir, url))) hash.update(chunk);
  }
  return hash.digest("hex");
}

export async function packReel(input, outputDirectory, { rightsConfirmed = false } = {}) {
  if (!rightsConfirmed) throw new Error("Confirm you have distribution rights with --confirm-distribution-rights");
  if (typeof input !== "string" || /^[a-z][a-z\d+.-]*:\/\//i.test(input)) throw new Error("Input must be one local MP4 or WebM file");
  const source = await realpath(input);
  if (!(await stat(source)).isFile()) throw new Error("Input must be a regular local file");
  const output = resolve(outputDirectory);
  await mkdir(output, { recursive: true });
  const staging = await mkdtemp(join(output, ".reel-"));
  try {
    const fragmentFile = join(staging, "fragmented.mp4");
    transcode(source, fragmentFile);
    const mimeType = getMimeType(fragmentFile);
    const { start, segments } = await split(fragmentFile, staging);
    const nativeUrl = "native.mp4";
    const nativeFile = join(staging, nativeUrl);
    run("ffmpeg", [
      "-nostdin", "-v", "error", "-filter_threads", "1", "-protocol_whitelist", "file", "-i", fragmentFile,
      "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart", nativeFile
    ]);
    const native = { url: nativeUrl, bytes: (await stat(nativeFile)).size };
    const manifest = { version: 1, mimeType, start, segments, native };
    const id = await assetId(staging, manifest);
    const manifestData = JSON.stringify(manifest, null, 2) + "\n";
    await writeFile(join(staging, "manifest.json"), manifestData);
    await rm(fragmentFile);
    const directory = join(output, id);
    try {
      await rename(staging, directory);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(error.code)) throw error;
      // Concurrent or repeated identical builds should not replace a published directory.
      if ((await readFile(join(directory, "manifest.json"), "utf8")) !== manifestData ||
          (await assetId(directory, manifest)) !== id) throw error;
    }
    return { directory, manifest };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [rights, input, output, ...rest] = process.argv.slice(2);
  if (rights !== "--confirm-distribution-rights" || !input || !output || rest.length) {
    console.error(`Usage: node ${basename(process.argv[1])} --confirm-distribution-rights INPUT OUTPUT_DIR`);
    process.exitCode = 1;
  } else {
    try {
      const { directory } = await packReel(input, output, { rightsConfirmed: true });
      console.log(join(directory, "manifest.json"));
    } catch (error) {
      console.error(error.stderr?.trim() || error.message);
      process.exitCode = 1;
    }
  }
}
