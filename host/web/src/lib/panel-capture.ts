// Screen capture for panels (PC Display). Browsers refuse getDisplayMedia in a panel's
// opaque-origin iframe ("Invalid security origin" in Chromium), so the app page captures,
// scales the picture to fit the requested size (black bars, aspect kept) and encodes it with
// WebCodecs; the panel receives encoded chunks and decides what to do with them.
import type { CaptureChunk, CaptureEncoder, CaptureOptions, CaptureStats, PanelCapture } from "./panel-host.ts";

/** A still screen sends no frames: a requested keyframe is made from the last frame after this. */
const STILL_KEY_MS = 100;
/** Frames waiting in the encoder plus chunks the panel has not read; beyond it frames are skipped. */
const MAX_BACKLOG = 4;

type FrameSource = { readable: ReadableStream<VideoFrame> };
type TrackProcessor = new (o: { track: MediaStreamTrack }) => FrameSource;

const median = (v: number[]) => {
  if (!v.length) return NaN;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** Where a w×h picture goes inside W×H: as large as fits, centred. */
export function fit(w: number, h: number, W: number, H: number): { x: number; y: number; w: number; h: number } {
  const s = Math.min(W / w, H / h);
  const dw = Math.round(w * s), dh = Math.round(h * s);
  return { x: (W - dw) >> 1, y: (H - dh) >> 1, w: dw, h: dh };
}

function encoderConfig(e: CaptureEncoder, width: number, height: number): VideoEncoderConfig {
  return {
    codec: e.codec, width, height, bitrate: e.bitrate, framerate: e.framerate, bitrateMode: e.bitrateMode,
    latencyMode: "realtime", hardwareAcceleration: e.hardwareAcceleration,
    ...(e.codec.startsWith("avc1") ? { avc: { format: "annexb" } } : { hevc: { format: "annexb" } }),
  } as VideoEncoderConfig;
}

/** Ask the user what to share. Called first, while the click's user activation lasts. */
function pick(o: CaptureOptions): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getDisplayMedia)
    return Promise.reject(new Error("this browser can't share the screen (use Chrome or Edge on a computer)"));
  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: o.fps, max: o.fps }, width: { ideal: o.width }, height: { ideal: o.height },
      displaySurface: o.surface },
    audio: false,
    // Chromium hints: don't offer this app's own tab, let the user switch what is shared mid-stream
    selfBrowserSurface: "exclude", surfaceSwitching: "include", monitorTypeSurfaces: "include", systemAudio: "exclude",
  } as DisplayMediaStreamOptions).catch((e: unknown) => {
    if (e instanceof DOMException && e.name === "NotAllowedError")
      throw new Error("screen sharing was cancelled or blocked");
    throw e;
  });
}

export async function startDisplayCapture(o: CaptureOptions): Promise<PanelCapture> {
  const media = await pick(o);
  const track = media.getVideoTracks()[0];
  try { track.contentHint = "motion"; } catch { /* ignore */ }

  // ---- encoder: the first configuration that encodes a black test frame ----
  let first: ((m: EncodedVideoChunkMetadata | undefined) => void) | undefined;
  let failed: ((e: Error) => void) | undefined;
  let onChunk: (chunk: EncodedVideoChunk) => void = () => {};
  let onError: (e: Error) => void = () => {};
  let encoder: VideoEncoder | undefined;
  let info: PanelCapture["info"] | undefined;
  const failures: string[] = [];
  for (const [i, e] of o.encoders.entries()) {
    const config = encoderConfig(e, o.width, o.height);
    const enc = new VideoEncoder({
      output: (ch, meta) => { if (first) { first(meta); first = undefined; } else onChunk(ch); },
      error: (err) => { if (failed) failed(err); else onError(err); },
    });
    try {
      const meta = await new Promise<EncodedVideoChunkMetadata | undefined>((ok, fail) => {
        first = ok; failed = fail;
        setTimeout(() => fail(new Error("no output within 3 s")), 3000);
        enc.configure(config);
        const canvas = new OffscreenCanvas(o.width, o.height);
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "#000"; ctx.fillRect(0, 0, o.width, o.height);
        const f = new VideoFrame(canvas, { timestamp: 0 });
        enc.encode(f, { keyFrame: true });
        f.close();
      });
      failed = undefined;
      const d = meta?.decoderConfig;
      encoder = enc;
      info = { encoder: i, failures, codec: d?.codec ?? e.codec, width: d?.codedWidth ?? o.width, height: d?.codedHeight ?? o.height };
      break;
    } catch (err) {
      failed = undefined; first = undefined;
      try { enc.close(); } catch { /* ignore */ }
      failures.push(`${e.codec} (${e.hardwareAcceleration}): ${(err as Error).message}`);
    }
  }
  if (!encoder || !info) {
    media.getTracks().forEach((t) => t.stop());
    throw new Error(`no encoder started: ${failures.join("; ")}`);
  }
  const enc = encoder;

  // ---- chunks for the panel ----
  let ended: string | null = null;
  let flowing = false;          // frames are encoded only once the panel reads (it starts its link first)
  let keyWanted = true;
  let n = 0;
  const queue: CaptureChunk[] = [];
  let waiter: { ok(c: CaptureChunk): void; fail(e: Error): void } | null = null;
  const st = { captured: 0, dropped: 0, enc: [] as number[], source: "", t: performance.now() };
  const startedAt = new Map<number, number>();

  onChunk = (ch) => {
    const t0 = startedAt.get(ch.timestamp);
    startedAt.delete(ch.timestamp);
    if (t0 !== undefined) st.enc.push(performance.now() - t0);
    const bytes = new Uint8Array(ch.byteLength);
    ch.copyTo(bytes);
    const chunk = { key: ch.type === "key", bytes };
    if (waiter) { waiter.ok(chunk); waiter = null; } else queue.push(chunk);
  };
  onError = (e) => end(`encoder: ${e.message}`);

  const canvas = new OffscreenCanvas(o.width, o.height);
  const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true })!;
  ctx.imageSmoothingQuality = "high";
  let lastFrame: VideoFrame | null = null;
  let stillKey: ReturnType<typeof setTimeout> | undefined;

  // `again`: the last frame once more, as a requested keyframe on a still screen
  const encodeFrame = (f: VideoFrame, again = false) => {
    if (ended || !flowing) { f.close(); return; }
    if (!again) { st.captured++; st.source = `${f.displayWidth}x${f.displayHeight}`; }
    if (enc.encodeQueueSize > 1 || enc.encodeQueueSize + queue.length >= MAX_BACKLOG) {
      if (!again) st.dropped++;
      f.close();
      return;
    }
    let frame = f;
    if (again) {
      frame = new VideoFrame(f, { timestamp: Math.round(performance.now() * 1000) });
      f.close();
    } else if (f.displayWidth !== o.width || f.displayHeight !== o.height) {
      const r = fit(f.displayWidth, f.displayHeight, o.width, o.height);
      ctx.fillStyle = "#000"; ctx.fillRect(0, 0, o.width, o.height);
      ctx.drawImage(f, r.x, r.y, r.w, r.h);
      frame = new VideoFrame(canvas, { timestamp: f.timestamp });
      f.close();
    }
    const key = keyWanted || n % o.gop === 0;
    keyWanted = false;
    clearTimeout(stillKey); stillKey = undefined;
    startedAt.set(frame.timestamp, performance.now());
    enc.encode(frame, { keyFrame: key });
    n++;
    lastFrame?.close();
    lastFrame = frame.clone();
    frame.close();
  };

  let cancelReader: (() => void) | null = null;
  const MSTP = (window as unknown as { MediaStreamTrackProcessor?: TrackProcessor }).MediaStreamTrackProcessor;
  if (MSTP) {
    const reader = new MSTP({ track }).readable.getReader();
    cancelReader = () => { void reader.cancel(); };
    void (async () => {
      try { for (;;) { const { value, done } = await reader.read(); if (done) break; encodeFrame(value); } }
      catch { /* stopped */ }
    })();
  } else {
    // one frame per repaint of a video element: at most this display's refresh rate
    const v = document.createElement("video");
    v.srcObject = media; v.muted = true;
    await v.play();
    const cb = () => { if (ended) return; encodeFrame(new VideoFrame(v, { timestamp: Math.round(performance.now() * 1000) })); v.requestVideoFrameCallback(cb); };
    v.requestVideoFrameCallback(cb);
    cancelReader = () => { v.pause(); v.srcObject = null; };
  }

  function end(reason: string) {
    if (ended) return;
    ended = reason;
    clearTimeout(stillKey);
    cancelReader?.();
    media.getTracks().forEach((t) => t.stop());
    try { enc.close(); } catch { /* ignore */ }
    lastFrame?.close(); lastFrame = null;
    queue.length = 0;
    waiter?.fail(new Error(reason)); waiter = null;
  }
  track.addEventListener("ended", () => end("screen sharing ended"));

  return {
    info,
    read: () => {
      if (ended) return Promise.reject(new Error(ended));
      if (!flowing) { flowing = true; keyWanted = true; }
      const next = queue.shift();
      if (next) return Promise.resolve(next);
      return new Promise((ok, fail) => { waiter = { ok, fail }; });
    },
    key: () => {
      if (ended) return;
      keyWanted = true;
      if (stillKey !== undefined) return;
      stillKey = setTimeout(() => {
        stillKey = undefined;
        // no new frame took the request: a still screen sends none, so repeat the last one
        if (keyWanted && lastFrame) encodeFrame(lastFrame.clone(), true);
      }, STILL_KEY_MS);
    },
    stats: (): CaptureStats => {
      const t = performance.now(), dt = Math.max(0.001, (t - st.t) / 1000);
      const out = { captureFps: st.captured / dt, trackFps: track.getSettings().frameRate ?? null, source: st.source,
        encDropped: st.dropped, encodeP50: median(st.enc) };
      st.captured = 0; st.dropped = 0; st.enc = []; st.t = t;
      return out;
    },
    close: async () => end("stopped"),
  };
}
