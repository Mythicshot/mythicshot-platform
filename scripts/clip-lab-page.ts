// The page of scripts/clip-browser-check.ts: drives the clip editor's real worker
// (src/clip/worker.ts) in a headless browser and plays its result back through the browser's own
// decoder. Exposes window.lab for the check to call. Not part of the app.
import { BlobSource, Input, MP4, VideoSampleSink } from "mediabunny";

type Msg = { type: string; [k: string]: unknown };

function call(worker: Worker, message: unknown, until: string[], onProgress?: (m: Msg) => void): Promise<Msg> {
  return new Promise((resolve) => {
    const on = (e: MessageEvent) => {
      const m = e.data as Msg;
      if (m.type === "progress") onProgress?.(m);
      if (until.includes(m.type)) {
        worker.removeEventListener("message", on);
        resolve(m);
      }
    };
    worker.addEventListener("message", on);
    worker.postMessage(message);
  });
}

const lab = {
  async probe() {
    const w = new Worker("/w.js");
    const t0 = performance.now();
    const r = await call(w, { type: "probe" }, ["probed"]);
    w.terminate();
    return { support: r.support, ms: Math.round(performance.now() - t0), ua: navigator.userAgent };
  },
  /** Opens the clip at `url`, makes it with the edit list, posts the result to /out/<name>, answers the timings and sizes. */
  async run(url: string, edits: unknown, maxBytes: number, bitrate: number | null, name: string) {
    const blob = await (await fetch(url)).blob();
    const w = new Worker("/w.js");
    const t0 = performance.now();
    const opened = await call(w, { type: "open", file: blob }, ["opened"]);
    const t1 = performance.now();
    if (opened.problem !== null) {
      w.terminate();
      return { opened: { problem: opened.problem } };
    }
    const info = opened.info as { width: number; height: number; duration: number; frameTimes: number[]; sound: boolean };
    let progressCount = 0;
    const made = await call(w, { type: "make", edits, maxBytes, ...(bitrate === null ? {} : { bitrate }) }, ["made", "failed"], () => progressCount++);
    const t2 = performance.now();
    w.terminate();
    if (made.type === "failed") return { failed: made.reason };
    const mp4 = made.mp4 as ArrayBuffer;
    await fetch(`/out/${name}.mp4`, { method: "POST", body: mp4 });
    await fetch(`/out/${name}-preview.jpg`, { method: "POST", body: made.preview as ArrayBuffer });
    return {
      source: { width: info.width, height: info.height, durationMs: Math.round(info.duration / 1000), frames: info.frameTimes.length, sound: info.sound, bytes: blob.size },
      openMs: Math.round(t1 - t0),
      makeMs: Math.round(t2 - t1),
      progressMessages: progressCount,
      out: { bytes: mp4.byteLength, width: made.width, height: made.height, durationMs: made.durationMs, codec: made.codec, bitrate: made.bitrate, previewBytes: (made.preview as ArrayBuffer).byteLength },
    };
  },
  /** Plays a file back through the browser's decoder: frames decoded, its codec and size. */
  async verify(url: string) {
    const blob = await (await fetch(url)).blob();
    const input = new Input({ source: new BlobSource(blob), formats: [MP4] });
    const track = await input.getPrimaryVideoTrack();
    if (track === null) return { error: "no video track" };
    let frames = 0;
    let first = -1;
    let last = -1;
    for await (const s of new VideoSampleSink(track).samples()) {
      if (first < 0) first = s.timestamp;
      last = s.timestamp;
      frames++;
      s.close();
    }
    return { frames, codec: await track.getCodecParameterString(), width: track.codedWidth, height: track.codedHeight, first, last, audio: (await input.getAudioTracks()).length };
  },
};

(window as unknown as { lab: typeof lab }).lab = lab;
