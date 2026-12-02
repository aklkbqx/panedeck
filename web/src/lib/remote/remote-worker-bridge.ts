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

/**
 * Owns the same-origin ES module WebCodecs + WebGPU/WebGL2/Canvas2D Worker lifecycle
 * (`worker-src 'self'`, zero `blob:`) and caches the resolved GPU backend tier.
 */
export class RemoteWorkerBridge {
  private worker: Worker | null = null;
  private transferred = false;
  private _backend: WorkerRendererBackend | null = null;
  private readonly callbacks: RemoteWorkerBridgeCallbacks;

  constructor(callbacks: RemoteWorkerBridgeCallbacks) {
    this.callbacks = callbacks;
  }

  get backend(): WorkerRendererBackend | null {
    return this._backend;
  }

  attachCanvas(el: HTMLCanvasElement | null): void {
    if (!el || this.transferred || typeof Worker === "undefined") return;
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
          this._backend = msg.backend;
          if (this.callbacks.isCanvasVisible()) {
            this.callbacks.onTelemetry({ rendererBackend: msg.backend });
          }
        } else if (msg.type === "renderer_lost") {
          this.dispose();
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
        this.dispose();
        this.callbacks.onTelemetry({ rendererBackend: "video" });
        this.callbacks.onWorkerError?.(message);
        this.callbacks.onRendererLost();
      };
      worker.postMessage({ type: "init", canvas: offscreen }, [offscreen]);
    } catch {
      this.worker = null;
    }
  }

  configure(cfg: {
    codec: string;
    codedWidth: number;
    codedHeight: number;
    description?: ArrayBuffer;
  }): void {
    if (!this.worker) return;
    const transfer = cfg.description ? [cfg.description] : [];
    this.worker.postMessage({ type: "configure", ...cfg }, transfer);
  }

  pushChunk(timestampUs: number, isKey: boolean, data: ArrayBuffer): void {
    this.worker?.postMessage({ type: "chunk", timestampUs, isKey, data }, [data]);
  }

  setCrop(u0: number, v0: number, u1: number, v1: number): void {
    this.worker?.postMessage({ type: "set_crop", u0, v0, u1, v1 });
  }

  resize(width: number, height: number): void {
    this.worker?.postMessage({ type: "resize_canvas", width, height });
  }

  requestLoupeSample(normX: number, normY: number, zoom: number): void {
    this.worker?.postMessage({ type: "request_loupe", normX, normY, zoom });
  }

  dispose(): void {
    if (this.worker) {
      try {
        this.worker.postMessage({ type: "close" });
        this.worker.terminate();
      } catch {
        // ignore worker shutdown errors
      }
      this.worker = null;
    }
    this.transferred = false;
    this._backend = null;
  }
}
