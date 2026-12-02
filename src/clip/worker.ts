// The clip editor's worker (Plan 18b, card W4a): a dedicated Web Worker that makes the new clip in
// the browser, so the server never opens a clip. It is served as a file of its own with a content
// hash in its name (scripts/clip-bundle.ts, src/clip-assets.ts), under its own policy, and talks to
// the page (src/clip/main.ts) by messages only:
//
//   page -> worker  { type: "probe" }                       the support check
//                   { type: "open", file: Blob, source }    read a source clip (source: the page's number for it)
//                   { type: "make", edits, maxBytes }       make the new clip from the opened one
//   worker -> page  { type: "probed", support }
//                   { type: "opened", info, problem, bitrate }
//                   { type: "progress", done, total }
//                   { type: "made", mp4, preview, width, height, durationMs, source }   (both buffers transferred;
//                                                                                    source: the open it was made from)
//                   { type: "failed", reason }
//
// Cancel is the page ending the worker (terminate), which stops every decoder and encoder and frees
// everything it held; the page starts a new one for the next run. Reading and writing the MP4 is
// Mediabunny's (MPL-2.0, see THIRD-PARTY-NOTICES.md); decoding and encoding are the browser's own
// WebCodecs. At most a few decoded frames are alive at once: each source frame is drawn onto one
// OffscreenCanvas at the new size and closed, each new frame closed as soon as the encoder took it,
// and the encoder's queue is held short. The finished file is built in memory with its index at the
// front (faststart), as the Windows app writes a shared clip.
import { BlobSource, BufferTarget, EncodedPacket, EncodedPacketSink, EncodedVideoPacketSource, Input, MP4, Mp4OutputFormat, Output, VideoSampleSink } from "mediabunny";
import { avcRecordFromKeyframe } from "./avc.ts";
import { MAX_FRAME_MACROBLOCKS, chooseBitrate, codecCandidates, keyframeEvery, macroblocks, retryBitrate } from "./encode-rules.ts";
import { MAX_SOURCE_US, sourceProblem, type SourceInfo, type Support } from "./decide.ts";
import { framePlan, outputDuration, outputRate, outputSize, sourceRange, sourceRate, type Edits } from "./plan.ts";
import { previewSize, PREVIEW_MAX_BYTES, PREVIEW_QUALITIES } from "./preview-rules.ts";

type Failure = "codec" | "too_large" | "unreadable" | "nothing_kept" | "no_encoder" | "short" | "failed";
class Stop extends Error {
  /** For too_large: the size the clip was heading for, and the bitrate it was made at. */
  constructor(
    readonly reason: Failure,
    readonly projected = 0,
    readonly bitrate = 0,
  ) {
    super(reason);
  }
}

/** The most packets the worker reads the times of: ten minutes at 240 frames a second. A file claiming more is refused. */
const MAX_PACKETS = 144_000;

const scope = self as unknown as { postMessage(m: unknown, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent) => void) | null };
const post = (m: unknown, transfer: Transferable[] = []) => scope.postMessage(m, transfer);

/** The opened source: kept between "open" and "make". */
let opened: { input: Input; file: Blob; info: SourceInfo; source: number | null } | null = null;
/** Counts opens, so one that finishes after a later one started never puts its older source in place. */
let opens = 0;

scope.onmessage = (e: MessageEvent) => {
  const m = e.data as { type?: unknown };
  if (m === null || typeof m !== "object") return;
  if (m.type === "probe") void probe().then((support) => post({ type: "probed", support }));
  else if (m.type === "open") {
    const mo = m as { file: Blob; source?: unknown };
    void open(mo.file, typeof mo.source === "number" ? mo.source : null);
  }
  else if (m.type === "make") {
    const mm = m as { edits: Edits; maxBytes: number; bitrate?: unknown };
    // `bitrate` is for scripts/clip-browser-check.ts alone (the quality measurements): the page never sends it.
    void make(mm.edits, mm.maxBytes, typeof mm.bitrate === "number" && Number.isFinite(mm.bitrate) && mm.bitrate > 0 ? mm.bitrate : null);
  }
};

/** The support check: WebCodecs in a worker, an H.264 encoder for a usual size, and a short trial encode decoded back, since some browsers answer "supported" and then fail. */
async function probe(): Promise<Support> {
  if (typeof VideoEncoder !== "function" || typeof VideoDecoder !== "function" || typeof VideoFrame !== "function" || typeof OffscreenCanvas !== "function" || typeof EncodedVideoChunk !== "function") {
    return { ok: false, reason: "no_webcodecs" };
  }
  const found = await encoderConfig(640, 360, 30, 1_000_000);
  if (found === null) return { ok: false, reason: "no_h264" };
  try {
    const ok = await withTimeout(trial(found.config), 15_000);
    return ok ? { ok: true, codec: found.config.codec, format: found.format } : { ok: false, reason: "trial_failed" };
  } catch {
    return { ok: false, reason: "trial_failed" };
  }
}

/** The first encoder setting this browser takes for that size: each profile at its level, in the MP4 layout first, else Annex B. */
async function encoderConfig(width: number, height: number, rate: number, bitrate: number): Promise<{ config: VideoEncoderConfig; format: "avc" | "annexb" } | null> {
  for (const format of ["avc", "annexb"] as const) {
    for (const codec of codecCandidates(width, height, rate, bitrate)) {
      const config: VideoEncoderConfig = { codec, width, height, bitrate, framerate: rate, bitrateMode: "variable", latencyMode: "quality", avc: { format } };
      try {
        const s = await VideoEncoder.isConfigSupported(config);
        if (s.supported === true) return { config, format };
      } catch {
        // A setting the browser cannot even read: the next one.
      }
    }
  }
  return null;
}

/** Ten frames encoded and the result decoded back: true when every step answered. */
async function trial(config: VideoEncoderConfig): Promise<boolean> {
  const chunks: EncodedVideoChunk[] = [];
  let decoderConfig: VideoDecoderConfig | undefined;
  let failed = false;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      chunks.push(chunk);
      if (meta?.decoderConfig !== undefined && decoderConfig === undefined) decoderConfig = meta.decoderConfig;
    },
    error: () => (failed = true),
  });
  encoder.configure(config);
  const canvas = new OffscreenCanvas(config.width, config.height);
  const ctx = canvas.getContext("2d", { alpha: false });
  if (ctx === null) return false;
  for (let i = 0; i < 10; i++) {
    ctx.fillStyle = i % 2 === 0 ? "#2b2140" : "#e8b84a";
    ctx.fillRect(0, 0, config.width, config.height);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(20 + i * 10, 20, 60, 30);
    const frame = new VideoFrame(canvas, { timestamp: (i * 1_000_000) / 30, duration: 1_000_000 / 30 });
    encoder.encode(frame, { keyFrame: i === 0 });
    frame.close();
  }
  await encoder.flush();
  encoder.close();
  if (failed || chunks.length === 0 || chunks[0].type !== "key" || decoderConfig === undefined) return false;
  let decoded = 0;
  let decodeFailed = false;
  const decoder = new VideoDecoder({
    output: (f) => {
      decoded++;
      f.close();
    },
    error: () => (decodeFailed = true),
  });
  decoder.configure(decoderConfig);
  for (const c of chunks) decoder.decode(c);
  await decoder.flush();
  decoder.close();
  return !decodeFailed && decoded > 0;
}

/** Reads a source clip: its codec, size, orientation, sound, length and every frame's time, without decoding a frame. */
async function open(file: Blob, source: number | null = null): Promise<void> {
  const mine = ++opens;
  opened = null;
  let info: SourceInfo | null = null;
  try {
    const input = new Input({ source: new BlobSource(file), formats: [MP4] });
    const track = await input.getPrimaryVideoTrack();
    if (track !== null) {
      const frameTimes: number[] = [];
      // The size and the length first: a file of a picture or a length the editor refuses has none of its packets read.
      const whole = Math.round((await track.computeDuration()) * 1_000_000);
      const readable = macroblocks(track.codedWidth, track.codedHeight) <= MAX_FRAME_MACROBLOCKS && whole <= MAX_SOURCE_US + 100_000;
      if (readable) {
        for await (const p of new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly: true })) {
          frameTimes.push(Math.round(p.timestamp * 1_000_000));
          // More packets than ten minutes can hold: no frame times the editor will use.
          if (frameTimes.length > MAX_PACKETS) {
            frameTimes.length = 0;
            break;
          }
        }
      }
      frameTimes.sort((a, b) => a - b);
      const first = frameTimes.length > 0 ? frameTimes[0] : 0;
      // Times from the first frame, which is where a player starts the clip.
      for (let i = 0; i < frameTimes.length; i++) frameTimes[i] -= first;
      const end = whole - first;
      info = {
        codec: track.codec,
        width: track.codedWidth,
        height: track.codedHeight,
        rotation: track.rotation,
        flipped: await track.getFlip(),
        squarePixels: track.squarePixelWidth === track.codedWidth && track.squarePixelHeight === track.codedHeight,
        sound: (await input.getAudioTracks()).length > 0,
        decodable: track.codec === "avc" ? await track.canDecode() : false,
        duration: end,
        frameTimes,
      };
      if (mine !== opens) return;
      opened = { input, file, info: { ...info, frameTimes }, source };
    }
  } catch {
    info = null;
  }
  const problem = sourceProblem(info);
  // The frame times stay here: the page needs only their count and the moments it steps through.
  post({ type: "opened", info: info === null ? null : { ...info }, problem, sourceBitrate: info === null || info.duration <= 0 ? 0 : (file.size * 8) / (info.duration / 1_000_000) });
}

/** Makes the new clip from the opened source and the edit list, within `maxBytes`. */
async function make(edits: Edits, maxBytes: number, bitrate: number | null): Promise<void> {
  try {
    // The source it is made from, held for the whole make: an "open" arriving meanwhile changes nothing of it,
    // and the result names it, so the page can tell a result of an older source from one of the current.
    const from = opened;
    if (from === null || sourceProblem(from.info) !== null) throw new Stop("unreadable");
    let result;
    try {
      result = await makeClip(from.input, from.info, from.file.size, edits, maxBytes, bitrate);
    } catch (err) {
      // Past the size limit: once more at a lower bitrate, saying so; a second time it is refused.
      const next = err instanceof Stop && err.reason === "too_large" && err.projected > 0 ? retryBitrate(err.bitrate, maxBytes, err.projected) : null;
      if (next === null) throw err;
      post({ type: "retrying" });
      result = await makeClip(from.input, from.info, from.file.size, edits, maxBytes, next);
    }
    post({ type: "made", ...result, source: from.source }, [result.mp4, result.preview]);
  } catch (err) {
    post({ type: "failed", reason: err instanceof Stop ? err.reason : isCodecError(err) ? "codec" : "failed" });
  }
}

/** A failure of the browser's decoder or encoder (lost when the tab was hidden or the machine slept, among others). */
function isCodecError(err: unknown): boolean {
  return err instanceof DOMException || (err instanceof Error && /codec|decod|encod|reclaim/i.test(err.message));
}

async function makeClip(input: Input, info: SourceInfo, sourceBytes: number, edits: Edits, maxBytes: number, asked: number | null) {
  const track = await input.getPrimaryVideoTrack();
  if (track === null) throw new Stop("unreadable");
  const firstTime = (await track.getFirstTimestamp()) * 1_000_000;
  const rate = outputRate(sourceRate(info.frameTimes, info.duration));
  const plan = framePlan(info.frameTimes, info.duration, edits, rate);
  if (plan === null) throw new Stop("nothing_kept");
  const size = outputSize(info.width, info.height, edits.scale);
  const chosen = chooseBitrate({
    sourceBytes,
    sourceDurationUs: info.duration,
    sourceWidth: info.width,
    sourceHeight: info.height,
    width: size.width,
    height: size.height,
    speed: edits.speed,
    outputDurationUs: outputDuration(edits, info.duration),
    maxBytes,
  });
  if (chosen === null) throw new Stop("too_large");
  const bitrate = asked === null ? chosen : Math.round(asked);
  const found = await encoderConfig(size.width, size.height, plan.rate, bitrate);
  if (found === null) throw new Stop("no_encoder");

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const source = new EncodedVideoPacketSource("avc");
  output.addVideoTrack(source, { frameRate: plan.rate });
  await output.start();

  // Every chunk goes to the file in the order the encoder gave it; the chain also carries the muxer's backpressure.
  let chain: Promise<void> = Promise.resolve();
  let encoderError: unknown = null;
  let offset: number | null = null;
  // The bytes the encoder has handed over: the run stops as soon as they pass the limit, not after the whole clip.
  let sent = 0;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      sent += chunk.byteLength;
      // The first chunk is the first keyframe, the new clip's start: Firefox's encoder hands it back one frame late (33 ms at 30 fps), so every time is taken from it.
      if (offset === null) offset = chunk.timestamp;
      const raw = EncodedPacket.fromEncodedChunk(chunk);
      const packet = offset === 0 ? raw : raw.clone({ timestamp: raw.timestamp - offset / 1_000_000 });
      // The first keyframe's own parameter sets make the record (src/clip/avc.ts): Firefox's encoder hands over a broken one.
      let m = meta;
      if (meta?.decoderConfig !== undefined && found.format === "avc" && chunk.type === "key") {
        const record = avcRecordFromKeyframe(packet.data);
        if (record !== null) m = { ...meta, decoderConfig: { ...meta.decoderConfig, description: record } };
      }
      chain = chain.then(() => source.add(packet, m));
    },
    error: (e) => (encoderError = e ?? new Error("encoder")),
  });
  encoder.configure(found.config);
  const canvas = new OffscreenCanvas(size.width, size.height);
  const ctx = canvas.getContext("2d", { alpha: false });
  if (ctx === null) throw new Stop("no_encoder");
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#000000";
  const keyEvery = keyframeEvery(plan.rate);
  const frameUs = 1_000_000 / plan.rate;
  const total = plan.source.length;
  const range = sourceRange(plan);
  let preview: ArrayBuffer | null = null;
  let k = 0;
  let index = range.first;
  let lastPost = 0;
  const sink = new VideoSampleSink(track);
  const from = (info.frameTimes[range.first] + firstTime) / 1_000_000;
  const until = (info.frameTimes[range.last] + firstTime + frameUs / 2) / 1_000_000;
  try {
    for await (const sample of sink.samples(from, until)) {
      try {
        if (encoderError !== null) throw encoderError;
        const at = Math.round(sample.timestamp * 1_000_000 - firstTime);
        while (index < info.frameTimes.length - 1 && info.frameTimes[index] < at - 1) index++;
        let drawn = false;
        // Every new frame that shows this source frame (or an earlier one the decoder did not give).
        while (k < total && plan.source[k] <= index) {
          if (!drawn) {
            if (size.drawWidth !== size.width || size.drawHeight !== size.height) ctx.fillRect(0, 0, size.width, size.height);
            sample.draw(ctx, 0, 0, size.drawWidth, size.drawHeight);
            drawn = true;
            if (preview === null) preview = await previewOf(canvas);
          }
          const frame = new VideoFrame(canvas, { timestamp: plan.times[k], duration: frameUs });
          try {
            encoder.encode(frame, { keyFrame: k % keyEvery === 0 });
          } finally {
            frame.close();
          }
          k++;
          while (encoder.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 2));
          if (encoderError !== null) throw encoderError;
          if (sent > maxBytes) throw new Stop("too_large", Math.round((sent * total) / Math.max(1, k)), bitrate);
        }
      } finally {
        sample.close();
      }
      const now = Date.now();
      if (now - lastPost > 250) {
        lastPost = now;
        post({ type: "progress", done: k, total });
      }
      if (k >= total) break;
    }
    if (k === 0 || preview === null) throw new Stop("unreadable");
    // Fewer source frames than the plan needs (a decoder that stopped early): never a short clip saved as the whole.
    if (k < total) throw new Stop("short");
    await encoder.flush();
    if (encoderError !== null) throw encoderError;
    await chain;
    source.close();
    await output.finalize();
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
  const mp4 = target.buffer;
  if (mp4 === null) throw new Stop("failed");
  if (mp4.byteLength > maxBytes) throw new Stop("too_large", mp4.byteLength, bitrate);
  post({ type: "progress", done: total, total });
  return { mp4, preview, width: size.width, height: size.height, durationMs: Math.max(1, Math.round(plan.duration / 1000)), codec: found.config.codec, bitrate };
}

/** The preview picture from the first kept frame: a JPEG within the platform's preview limits, smaller and plainer until it fits. */
async function previewOf(canvas: OffscreenCanvas): Promise<ArrayBuffer> {
  for (const side of [512, 384, 256]) {
    const s = previewSize(canvas.width, canvas.height, side);
    const small = new OffscreenCanvas(s.width, s.height);
    const c = small.getContext("2d", { alpha: false });
    if (c === null) break;
    c.imageSmoothingQuality = "high";
    c.drawImage(canvas, 0, 0, s.width, s.height);
    for (const quality of PREVIEW_QUALITIES) {
      const blob = await small.convertToBlob({ type: "image/jpeg", quality });
      if (blob.size <= PREVIEW_MAX_BYTES) return blob.arrayBuffer();
    }
  }
  throw new Stop("failed");
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
