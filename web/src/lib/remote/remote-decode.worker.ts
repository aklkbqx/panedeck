/**
 * Same-origin Vite ES module WebCodecs decode & GPU render worker (`worker-src 'self'`, zero `blob:`).
 * Enforces strict 1-deep "Latest Frame Wins" queue, WebGPU -> WebGL2 -> Canvas2D rendering,
 * and mandatory submit-before-close (`VideoFrame.close()` AFTER `queue.submit()` / `gl.flush()`)
 * to prevent iOS Safari Jetsam OOM kills and Apple IOSurface invalidation.
 */
import {
  createWorkerFrameRenderer,
  type MinimalVideoFrameLike,
  type NormalizedCropRect,
  type WorkerFrameRenderer,
  type WorkerRendererBackend,
} from "./remote-gpu-renderer";

export interface WorkerInitMessage {
  type: "init";
  canvas: OffscreenCanvas;
}

export interface WorkerConfigureMessage {
  type: "configure";
  codec: string;
  codedWidth: number;
  codedHeight: number;
  description?: ArrayBuffer;
}

export interface WorkerChunkMessage {
  type: "chunk";
  timestampUs: number;
  isKey: boolean;
  data: ArrayBuffer;
}

export interface WorkerResizeCanvasMessage {
  type: "resize_canvas";
  width: number;
  height: number;
}

export interface WorkerCropMessage {
  type: "set_crop";
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

export interface WorkerLoupeRequestMessage {
  type: "request_loupe";
  normX: number;
  normY: number;
  zoom: number;
}

export interface WorkerResetMessage {
  type: "reset" | "close";
}

export type RemoteDecodeWorkerInMessage =
  | WorkerInitMessage
  | WorkerConfigureMessage
  | WorkerChunkMessage
  | WorkerResizeCanvasMessage
  | WorkerCropMessage
  | WorkerLoupeRequestMessage
  | WorkerResetMessage;

export type RemoteDecodeWorkerOutMessage =
  | { type: "ready"; supported: boolean; backend: WorkerRendererBackend }
  | { type: "closed" }
  | { type: "renderer_lost" }
  | { type: "request_pli"; reason: string }
  | { type: "loupe_bitmap"; bitmap: ImageBitmap }
  | { type: "metrics"; fps: number; decodeMs: number; dropped: number; width: number; height: number }
  | { type: "error"; message: string };

interface MinimalVideoDecoder {
  readonly state: string;
  readonly decodeQueueSize: number;
  configure(cfg: Record<string, unknown>): void;
  decode(chunk: unknown): void;
  reset(): void;
  close(): void;
}

const g = self as unknown as {
  postMessage: (msg: RemoteDecodeWorkerOutMessage, transfer?: Transferable[]) => void;
  onmessage: ((ev: MessageEvent<RemoteDecodeWorkerInMessage>) => void) | null;
  createImageBitmap?: (
    source: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number
  ) => Promise<ImageBitmap>;
  VideoDecoder?: {
    new (init: {
      output: (frame: MinimalVideoFrameLike) => void;
      error: (err: Error) => void;
    }): MinimalVideoDecoder;
  };
  EncodedVideoChunk?: {
    new (init: { type: "key" | "delta"; timestamp: number; data: BufferSource }): unknown;
  };
  requestAnimationFrame?: (cb: () => void) => number;
};

let renderer: WorkerFrameRenderer | null = null;
let decoder: MinimalVideoDecoder | null = null;
let latestFrame: MinimalVideoFrameLike | null = null;
let lastConfig: WorkerConfigureMessage | null = null;
let pendingLoupe: { normX: number; normY: number; zoom: number } | null = null;
let loupeCaptureInFlight = false;
let awaitingKeyframe = true;
let crop: NormalizedCropRect = { u0: 0, v0: 0, u1: 1, v1: 1 };
let pendingSize: { width: number; height: number } | null = null;
let canvasW = 0;
let canvasH = 0;
let explicitResize = false;

let framesRendered = 0;
let framesDropped = 0;
let decodeAccumMs = 0;
let decodeCount = 0;
let lastChunkInMs = 0;
let lastMetricsTs = performance.now();
let lastFrameW = 0;
let lastFrameH = 0;
let rafScheduled = false;
let initEpoch = 0;
let workerClosed = false;
let preferSoftwareDecode = false;
let pliRequestTimestamps: number[] = [];
let metricsTimerId: ReturnType<typeof setInterval> | null = null;

function emitPliThrottled(reason: string): void {
  const now = performance.now();
  pliRequestTimestamps = pliRequestTimestamps.filter((ts) => now - ts < 10_000);
  if (pliRequestTimestamps.length >= 3) return;
  pliRequestTimestamps.push(now);
  g.postMessage({ type: "request_pli", reason });
}

function releasePendingFrame() {
  if (latestFrame) {
    latestFrame.close();
    latestFrame = null;
  }
}

function flushMetricsIfDue() {
  const now = performance.now();
  if (now - lastMetricsTs < 1000) return;
  const dtSec = Math.max(0.2, (now - lastMetricsTs) / 1000);
  g.postMessage({
    type: "metrics",
    fps: Math.round(framesRendered / dtSec),
    decodeMs: decodeCount > 0 ? Number((decodeAccumMs / decodeCount).toFixed(1)) : 0,
    dropped: framesDropped,
    width: lastFrameW,
    height: lastFrameH,
  });
  framesRendered = 0;
  framesDropped = 0;
  decodeAccumMs = 0;
  decodeCount = 0;
  lastMetricsTs = now;
}

function sampleLoupeFromFrame(frame: MinimalVideoFrameLike, fw: number, fh: number): void {
  if (!pendingLoupe || loupeCaptureInFlight || typeof g.createImageBitmap !== "function") return;
  if (typeof frame.clone !== "function") return;
  const req = pendingLoupe;
  pendingLoupe = null;
  let cloned: MinimalVideoFrameLike;
  try {
    cloned = frame.clone();
  } catch (err) {
    void err;
    return;
  }
  const sampleSpan = Math.max(24, Math.min(fw, fh) / (Math.max(1, req.zoom) * 3.2));
  const sw = Math.max(1, Math.min(fw, Math.round(sampleSpan)));
  const sh = Math.max(1, Math.min(fh, Math.round(sampleSpan)));
  const cx = Math.max(0, Math.min(1, req.normX)) * fw;
  const cy = Math.max(0, Math.min(1, req.normY)) * fh;
  const sx = Math.max(0, Math.min(fw - sw, Math.floor(cx - sw / 2)));
  const sy = Math.max(0, Math.min(fh - sh, Math.floor(cy - sh / 2)));
  loupeCaptureInFlight = true;
  void g
    .createImageBitmap(cloned, sx, sy, sw, sh)
    .then((bitmap) => {
      g.postMessage({ type: "loupe_bitmap", bitmap }, [bitmap]);
    })
    .catch(() => undefined)
    .finally(() => {
      loupeCaptureInFlight = false;
      try {
        cloned.close();
      } catch {
        // ignore closed frame
      }
    });
}

function schedulePaint() {
  if (rafScheduled) return;
  rafScheduled = true;
  const paint = () => {
    rafScheduled = false;
    const frame = latestFrame;
    if (!frame) return;
    latestFrame = null;

    try {
      if (renderer) {
        const fw = frame.displayWidth || lastFrameW;
        const fh = frame.displayHeight || lastFrameH;
        lastFrameW = fw;
        lastFrameH = fh;
        if (!explicitResize && fw > 0 && fh > 0 && (fw !== canvasW || fh !== canvasH)) {
          renderer.resize(fw, fh);
          canvasW = fw;
          canvasH = fh;
        }
        renderer.render(frame, crop);
        if (lastFrameW > 0 && lastFrameH > 0) sampleLoupeFromFrame(frame, lastFrameW, lastFrameH);
        framesRendered++;
      } else {
        framesDropped++;
      }
    } finally {
      // Mandatory close strictly AFTER renderer.render() submits GPU work
      frame.close();
    }
    flushMetricsIfDue();
  };

  if (typeof g.requestAnimationFrame === "function") {
    g.requestAnimationFrame(paint);
  } else {
    setTimeout(paint, 0);
  }
}

function recreateAndConfigureDecoder(cfg: WorkerConfigureMessage): boolean {
  if (decoder && decoder.state === "closed") {
    decoder = null;
  }
  ensureDecoder();
  if (!decoder) {
    g.postMessage({ type: "error", message: "webcodecs_unavailable" });
    return false;
  }
  const tryConfigure = (hw: "prefer-hardware" | "prefer-software") => {
    awaitingKeyframe = true;
    decoder!.configure({
      codec: cfg.codec,
      codedWidth: cfg.codedWidth,
      codedHeight: cfg.codedHeight,
      hardwareAcceleration: hw,
      optimizeForLatency: true,
      ...(cfg.description ? { description: cfg.description } : {}),
    });
  };
  try {
    tryConfigure(preferSoftwareDecode ? "prefer-software" : "prefer-hardware");
    return true;
  } catch (err) {
    if (!preferSoftwareDecode) {
      preferSoftwareDecode = true;
      try {
        tryConfigure("prefer-software");
        return true;
      } catch (swErr) {
        g.postMessage({
          type: "error",
          message: swErr instanceof Error ? swErr.message : "configure_failed",
        });
        return false;
      }
    }
    g.postMessage({
      type: "error",
      message: err instanceof Error ? err.message : "configure_failed",
    });
    return false;
  }
}

function ensureDecoder() {
  if (decoder && decoder.state !== "closed") return;
  decoder = null;
  if (typeof g.VideoDecoder !== "function") return;
  decoder = new g.VideoDecoder({
    output(frame) {
      if (lastChunkInMs > 0) {
        decodeAccumMs += Math.max(0, performance.now() - lastChunkInMs);
        decodeCount++;
      }
      if (latestFrame) {
        latestFrame.close();
        framesDropped++;
      }
      latestFrame = frame;
      schedulePaint();
    },
    error(err) {
      const broken = decoder;
      decoder = null;
      try {
        broken?.close();
      } catch {
        // ignore close on errored decoder
      }
      awaitingKeyframe = true;
      releasePendingFrame();
      emitPliThrottled(err?.message || "decoder_error");
    },
  });
}

async function handleInit(canvas: OffscreenCanvas) {
  workerClosed = false;
  const myEpoch = ++initEpoch;
  if (!metricsTimerId) {
    metricsTimerId = setInterval(() => {
      if (!workerClosed && decoder) flushMetricsIfDue();
    }, 1000);
  }
  renderer?.dispose();
  renderer = null;
  const nextRenderer = await createWorkerFrameRenderer(canvas, {
    onDeviceLost: () => {
      if (workerClosed || myEpoch !== initEpoch) return;
      renderer = null;
      releasePendingFrame();
      g.postMessage({ type: "renderer_lost" });
    },
  });
  if (workerClosed || myEpoch !== initEpoch) {
    nextRenderer?.dispose();
    return;
  }
  renderer = nextRenderer;
  if (renderer && pendingSize) {
    renderer.resize(pendingSize.width, pendingSize.height);
    canvasW = pendingSize.width;
    canvasH = pendingSize.height;
    pendingSize = null;
  } else if (renderer && lastConfig && lastConfig.codedWidth > 0 && lastConfig.codedHeight > 0 && !explicitResize) {
    renderer.resize(lastConfig.codedWidth, lastConfig.codedHeight);
    canvasW = lastConfig.codedWidth;
    canvasH = lastConfig.codedHeight;
  }
  const webCodecsOk =
    typeof g.VideoDecoder === "function" && typeof g.EncodedVideoChunk === "function";
  g.postMessage({
    type: "ready",
    supported: webCodecsOk && renderer !== null,
    backend: renderer?.backend ?? "canvas2d",
  });
}

function handleConfigure(msg: WorkerConfigureMessage) {
  lastConfig = {
    type: "configure",
    codec: msg.codec,
    codedWidth: msg.codedWidth,
    codedHeight: msg.codedHeight,
    ...(msg.description ? { description: msg.description.slice(0) } : {}),
  };
  if (!explicitResize && msg.codedWidth > 0 && msg.codedHeight > 0) {
    const w = Math.max(16, Math.round(msg.codedWidth));
    const h = Math.max(16, Math.round(msg.codedHeight));
    if (renderer && (w !== canvasW || h !== canvasH)) {
      renderer.resize(w, h);
      canvasW = w;
      canvasH = h;
    } else if (!renderer) {
      pendingSize = { width: w, height: h };
    }
  }
  recreateAndConfigureDecoder(lastConfig);
}

function handleChunk(msg: WorkerChunkMessage) {
  if (typeof g.EncodedVideoChunk !== "function") return;
  if ((!decoder || decoder.state === "closed" || decoder.state === "unconfigured") && lastConfig) {
    if (!msg.isKey) {
      framesDropped++;
      return;
    }
    if (!recreateAndConfigureDecoder(lastConfig)) return;
  }
  if (!decoder || decoder.state !== "configured") {
    return;
  }
  if (awaitingKeyframe && !msg.isKey) {
    framesDropped++;
    return;
  }
  if (decoder.decodeQueueSize >= 2 && !msg.isKey) {
    framesDropped++;
    awaitingKeyframe = true;
    emitPliThrottled("decode_queue_pressure");
    return;
  }
  try {
    lastChunkInMs = performance.now();
    const chunk = new g.EncodedVideoChunk({
      type: msg.isKey ? "key" : "delta",
      timestamp: msg.timestampUs,
      data: msg.data,
    });
    decoder.decode(chunk);
    if (msg.isKey) awaitingKeyframe = false;
  } catch {
    awaitingKeyframe = true;
    emitPliThrottled("decode_exception");
  }
}

g.onmessage = (ev: MessageEvent<RemoteDecodeWorkerInMessage>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === "init") {
    void handleInit(msg.canvas).catch((err) => {
      g.postMessage({ type: "ready", supported: false, backend: "canvas2d" });
      g.postMessage({
        type: "error",
        message: err instanceof Error ? err.message : "renderer_init_failed",
      });
    });
  } else if (msg.type === "resize_canvas") {
    const w = Math.max(16, Math.round(msg.width));
    const h = Math.max(16, Math.round(msg.height));
    explicitResize = true;
    if (renderer) {
      renderer.resize(w, h);
      canvasW = w;
      canvasH = h;
    } else {
      pendingSize = { width: w, height: h };
    }
  } else if (msg.type === "set_crop") {
    crop = {
      u0: Math.max(0, Math.min(1, msg.u0)),
      v0: Math.max(0, Math.min(1, msg.v0)),
      u1: Math.max(0, Math.min(1, msg.u1)),
      v1: Math.max(0, Math.min(1, msg.v1)),
    };
  } else if (msg.type === "request_loupe") {
    pendingLoupe = { normX: msg.normX, normY: msg.normY, zoom: msg.zoom };
  } else if (msg.type === "configure") {
    handleConfigure(msg);
  } else if (msg.type === "chunk") {
    handleChunk(msg);
  } else if (msg.type === "reset") {
    awaitingKeyframe = true;
    pendingLoupe = null;
    releasePendingFrame();
    try {
      decoder?.reset();
    } catch {
      // ignore reset errors
    }
  } else if (msg.type === "close") {
    workerClosed = true;
    initEpoch++;
    if (metricsTimerId) {
      clearInterval(metricsTimerId);
      metricsTimerId = null;
    }
    preferSoftwareDecode = false;
    pliRequestTimestamps = [];
    pendingLoupe = null;
    lastConfig = null;
    releasePendingFrame();
    try {
      decoder?.close();
    } catch {
      // ignore close errors
    }
    decoder = null;
    renderer?.dispose();
    renderer = null;
    g.postMessage({ type: "closed" });
  }
};
