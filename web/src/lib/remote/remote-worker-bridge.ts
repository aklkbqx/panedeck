import type { ExtendedRemoteTelemetryStats } from "../../state/remote-telemetry-store";
import type { RemoteDecodeWorkerOutMessage } from "./remote-decode.worker";
import type { WorkerRendererBackend } from "./remote-gpu-renderer";

export interface RemoteWorkerBridgeCallbacks {
  onRequestPli: (reason: string) => void;
  onTelemetry: (patch: Partial<ExtendedRemoteTelemetryStats>) => void;
  onRendererLost: () => void;
  onWorkerError?: (message: string) => void;
  onLoupeBitmap?: (bitmap: ImageBitmap) => void;
  isCanvasVisible: () => boolean;
}

interface CachedVideoConfig {
  codec: string;
  codedWidth: number;
  codedHeight: number;
  description?: ArrayBuffer;
}

/**
 * Owns the same-origin ES module WebCodecs + WebGPU/WebGL2/Canvas2D Worker lifecycle
 * (`worker-src 'self'`, zero `blob:`) and caches the resolved GPU backend tier.
 */
export class RemoteWorkerBridge {
  private worker: Worker | null = null;
  private transferred = false;
  private _backend: WorkerRendererBackend | null = null;
  private lastVideoConfig: CachedVideoConfig | null = null;
  private lastCrop: { u0: number; v0: number; u1: number; v1: number } | null = null;
  private lastResize: { width: number; height: number } | null = null;
  private readonly callbacks: RemoteWorkerBridgeCallbacks;

  constructor(callbacks: RemoteWorkerBridgeCallbacks) {
    this.callbacks = callbacks;
  }

  get backend(): WorkerRendererBackend | null {
    return this._backend;
  }

  attachCanvas(el: HTMLCanvasElement | null): void {
    if (!el) {
      if (this.worker || this.transferred) this.dispose(false);
      return;
    }
    if (this.transferred || typeof Worker === "undefined") return;
    if (typeof el.transferControlToOffscreen !== "function") return;
    try {
      const worker = new Worker(new URL("./remote-decode.worker.ts", import.meta.url), {
        type: "module",
      });
      const offscreen = el.transferControlToOffscreen();
      this.transferred = true;
      this.worker = worker;
      worker.onmessage = (ev: MessageEvent<RemoteDecodeWorkerOutMessage>) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === "ready") {
          if (!msg.supported) {
            this.dispose(false);
            this.callbacks.onTelemetry({ rendererBackend: "video" });
            this.callbacks.onRendererLost();
            return;
          }
          this._backend = msg.backend;
          if (this.callbacks.isCanvasVisible()) {
            this.callbacks.onTelemetry({ rendererBackend: msg.backend });
          }
          if (this.lastResize) {
            this.worker?.postMessage({
              type: "resize_canvas",
              width: this.lastResize.width,
              height: this.lastResize.height,
            });
          }
          if (this.lastCrop) {
            this.worker?.postMessage({ type: "set_crop", ...this.lastCrop });
          }
          if (this.lastVideoConfig) {
            this.postCachedConfigure(this.lastVideoConfig);
            this.callbacks.onRequestPli("worker_canvas_attached");
          } else if (this.callbacks.isCanvasVisible()) {
            this.callbacks.onRequestPli("worker_canvas_attached");
          }
        } else if (msg.type === "renderer_lost") {
          this.dispose(false);
          this.callbacks.onTelemetry({ rendererBackend: "video" });
          this.callbacks.onRendererLost();
        } else if (msg.type === "request_pli") {
          this.callbacks.onRequestPli(msg.reason);
        } else if (msg.type === "loupe_bitmap") {
          if (this.callbacks.onLoupeBitmap) this.callbacks.onLoupeBitmap(msg.bitmap);
          else msg.bitmap.close();
        } else if (msg.type === "error") {
          this.callbacks.onWorkerError?.(msg.message);
        } else if (msg.type === "metrics") {
          this.callbacks.onTelemetry({
            fps: msg.fps,
            decodeMs: msg.decodeMs,
            resolution: msg.width > 0 ? `${msg.width}x${msg.height}` : undefined,
          });
        }
      };
      worker.onerror = (ev) => {
        const message = ev.message || "worker_crashed";
        this.dispose(false);
        this.callbacks.onTelemetry({ rendererBackend: "video" });
        this.callbacks.onWorkerError?.(message);
        this.callbacks.onRendererLost();
      };
      worker.postMessage({ type: "init", canvas: offscreen }, [offscreen]);
    } catch {
      this.worker = null;
    }
  }

  configure(cfg: CachedVideoConfig): void {
    this.lastVideoConfig = {
      codec: cfg.codec,
      codedWidth: cfg.codedWidth,
      codedHeight: cfg.codedHeight,
      ...(cfg.description ? { description: cfg.description.slice(0) } : {}),
    };
    if (!this.worker) return;
    this.postCachedConfigure(this.lastVideoConfig);
  }

  private postCachedConfigure(cfg: CachedVideoConfig): void {
    if (!this.worker) return;
    const descCopy = cfg.description ? cfg.description.slice(0) : undefined;
    const transfer = descCopy ? [descCopy] : [];
    this.worker.postMessage(
      {
        type: "configure",
        codec: cfg.codec,
        codedWidth: cfg.codedWidth,
        codedHeight: cfg.codedHeight,
        ...(descCopy ? { description: descCopy } : {}),
      },
      transfer
    );
  }

  pushChunk(timestampUs: number, isKey: boolean, data: ArrayBuffer): void {
    this.worker?.postMessage({ type: "chunk", timestampUs, isKey, data }, [data]);
  }

  setCrop(u0: number, v0: number, u1: number, v1: number): void {
    this.lastCrop = { u0, v0, u1, v1 };
    this.worker?.postMessage({ type: "set_crop", u0, v0, u1, v1 });
  }

  resize(width: number, height: number): void {
    this.lastResize = { width, height };
    this.worker?.postMessage({ type: "resize_canvas", width, height });
  }

  requestLoupeSample(normX: number, normY: number, zoom: number): void {
    this.worker?.postMessage({ type: "request_loupe", normX, normY, zoom });
  }

  dispose(clearCache = false): void {
    if (this.worker) {
      const oldWorker = this.worker;
      this.worker = null;
      let workerTimer: ReturnType<typeof setTimeout> | null = null;
      const finishTerminate = () => {
        if (workerTimer) {
          clearTimeout(workerTimer);
          workerTimer = null;
        }
        try {
          oldWorker.terminate();
        } catch {
          // ignore worker termination errors
        }
      };
      try {
        oldWorker.onmessage = (ev: MessageEvent<RemoteDecodeWorkerOutMessage>) => {
          if (ev.data?.type === "closed") finishTerminate();
        };
        oldWorker.onerror = () => finishTerminate();
        oldWorker.postMessage({ type: "close" });
        workerTimer = setTimeout(finishTerminate, 80);
      } catch {
        finishTerminate();
      }
    }
    this.transferred = false;
    this._backend = null;
    if (clearCache) {
      this.lastVideoConfig = null;
      this.lastCrop = null;
      this.lastResize = null;
    }
  }
}
