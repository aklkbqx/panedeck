import { existsSync } from "node:fs";

export type CaptureEncoderKind = "h264_videotoolbox" | "h264_nvenc" | "libx264";

export interface CaptureOptions {
  fps?: number;
  bitrateKbps?: number;
  maxWidth?: number;
  displayIndex?: number;
  platform?: NodeJS.Platform;
  ffmpegBin?: string;
}

export interface NormalizedCaptureOptions {
  fps: number;
  bitrateKbps: number;
  maxWidth: number;
  displayIndex: number;
  platform: NodeJS.Platform;
}

export interface CaptureHandle {
  stream: ReadableStream<Uint8Array>;
  readonly encoder: string;
  stop: () => void;
}

const DEFAULT_FPS = 30;
const DEFAULT_BITRATE_KBPS = 6_000;
const DEFAULT_MAX_WIDTH = 1_920;
const DEFAULT_DISPLAY_INDEX = 0;
const SIGKILL_ESCALATION_MS = 500;

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeCaptureOptions(opts: CaptureOptions = {}): NormalizedCaptureOptions {
  return {
    fps: clampInt(opts.fps, DEFAULT_FPS, 10, 60),
    bitrateKbps: clampInt(opts.bitrateKbps, DEFAULT_BITRATE_KBPS, 500, 25_000),
    maxWidth: clampInt(opts.maxWidth, DEFAULT_MAX_WIDTH, 640, 2_560),
    displayIndex: clampInt(opts.displayIndex, DEFAULT_DISPLAY_INDEX, 0, 7),
    platform: opts.platform ?? process.platform,
  };
}

function isCleanExecutableCandidate(candidate: string): boolean {
  if (!candidate || /[\r\n\0]/.test(candidate)) return false;
  return existsSync(candidate);
}

/**
 * Resolves the out-of-process FFmpeg binary without invoking a shell.
 */
export function resolveFfmpegBinary(override?: string): string | null {
  const explicit = override?.trim() || process.env.PANEDECK_FFMPEG_BIN?.trim() || "";
  if (explicit) {
    if (/[\r\n\0]/.test(explicit)) return null;
    if (explicit.includes("/") || explicit.includes("\\")) {
      return existsSync(explicit) ? explicit : null;
    }
    return Bun.which(explicit) ?? null;
  }

  for (const knownPath of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
    if (isCleanExecutableCandidate(knownPath)) return knownPath;
  }
  return Bun.which("ffmpeg") ?? null;
}

export function primaryEncoderForPlatform(platform: NodeJS.Platform): CaptureEncoderKind {
  if (platform === "darwin") return "h264_videotoolbox";
  if (platform === "win32") return "h264_nvenc";
  return "libx264";
}

export function buildFfmpegCaptureArgs(
  rawOpts: CaptureOptions,
  encoder: CaptureEncoderKind
): string[] {
  const opts = normalizeCaptureOptions(rawOpts);
  const gop = opts.fps * 2;
  const scaleFilter = `scale=trunc(min(iw\\,${opts.maxWidth})/2)*2:-2`;

  let inputArgs: string[];
  if (opts.platform === "darwin") {
    inputArgs = [
      "-f",
      "avfoundation",
      "-framerate",
      String(opts.fps),
      "-capture_cursor",
      "1",
      "-i",
      `Capture screen ${opts.displayIndex}:none`,
    ];
  } else if (opts.platform === "win32") {
    inputArgs = [
      "-f",
      "gdigrab",
      "-framerate",
      String(opts.fps),
      "-draw_mouse",
      "1",
      "-i",
      "desktop",
    ];
  } else {
    const displayTarget = process.env.DISPLAY?.trim() || ":0.0";
    inputArgs = [
      "-f",
      "x11grab",
      "-framerate",
      String(opts.fps),
      "-i",
      displayTarget,
    ];
  }

  let encodeArgs: string[];
  if (encoder === "h264_videotoolbox") {
    encodeArgs = [
      "-pix_fmt",
      "nv12",
      "-c:v",
      "h264_videotoolbox",
      "-realtime",
      "true",
      "-allow_sw",
      "1",
      "-profile:v",
      "main",
      "-bf",
      "0",
      "-g",
      String(gop),
      "-b:v",
      `${opts.bitrateKbps}k`,
    ];
  } else if (encoder === "h264_nvenc") {
    encodeArgs = [
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "h264_nvenc",
      "-preset",
      "p1",
      "-tune",
      "ull",
      "-zerolatency",
      "1",
      "-profile:v",
      "main",
      "-bf",
      "0",
      "-g",
      String(gop),
      "-rc",
      "cbr",
      "-b:v",
      `${opts.bitrateKbps}k`,
    ];
  } else {
    encodeArgs = [
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-tune",
      "zerolatency",
      "-profile:v",
      "baseline",
      "-bf",
      "0",
      "-g",
      String(gop),
      "-b:v",
      `${opts.bitrateKbps}k`,
    ];
  }

  return [
    "-hide_banner",
    "-loglevel",
    "error",
    ...inputArgs,
    "-vf",
    scaleFilter,
    ...encodeArgs,
    "-bsf:v",
    "h264_metadata=aud=insert",
    "-f",
    "h264",
    "pipe:1",
  ];
}

function drainStreamBounded(stream: ReadableStream<Uint8Array> | null | undefined): () => void {
  if (!stream) return () => undefined;
  const reader = stream.getReader();
  let cancelled = false;
  void (async () => {
    try {
      while (!cancelled) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      // ignore drained stream errors
    } finally {
      reader.releaseLock();
    }
  })();
  return () => {
    cancelled = true;
    void reader.cancel().catch(() => undefined);
  };
}

function terminateChildProcess(proc: ReturnType<typeof Bun.spawn>): void {
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }, SIGKILL_ESCALATION_MS);
  if (typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }
  void proc.exited.then(() => clearTimeout(timer)).catch(() => clearTimeout(timer));
}

/**
 * Spawns an out-of-process FFmpeg H.264 Annex-B screen capture pipeline and falls back once
 * to `libx264` if the hardware encoder exits before emitting any encoded bytes.
 */
export function spawnScreenCapture(opts: CaptureOptions = {}): CaptureHandle {
  const ffmpegBin = resolveFfmpegBinary(opts.ffmpegBin);
  if (!ffmpegBin) {
    throw new Error("ffmpeg_unavailable");
  }
  const normalized = normalizeCaptureOptions(opts);
  const primaryEncoder = primaryEncoderForPlatform(normalized.platform);
  let activeEncoder: CaptureEncoderKind = primaryEncoder;
  let activeProc: ReturnType<typeof Bun.spawn> | null = null;
  let activeStdoutReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cancelStderrDrain: (() => void) | null = null;
  let stopped = false;
  let streamClosed = false;

  const cleanupProc = () => {
    cancelStderrDrain?.();
    cancelStderrDrain = null;
    if (activeStdoutReader) {
      void activeStdoutReader.cancel().catch(() => undefined);
      activeStdoutReader = null;
    }
    if (activeProc) {
      terminateChildProcess(activeProc);
      activeProc = null;
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    cleanupProc();
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const closeOnce = () => {
        if (streamClosed) return;
        streamClosed = true;
        try {
          controller.close();
        } catch {
          // already closed/errored
        }
      };

      const runEncoder = async (encoder: CaptureEncoderKind): Promise<number> => {
        if (stopped) return 0;
        activeEncoder = encoder;
        const args = buildFfmpegCaptureArgs(normalized, encoder);
        const proc = Bun.spawn([ffmpegBin, ...args], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        activeProc = proc;
        cancelStderrDrain = drainStreamBounded(
          typeof proc.stderr === "number" ? null : (proc.stderr ?? null)
        );
        const stdout = typeof proc.stdout === "number" ? null : (proc.stdout ?? null);
        if (!stdout) {
          terminateChildProcess(proc);
          return 0;
        }
        const reader = stdout.getReader();
        activeStdoutReader = reader;
        let bytesEmitted = 0;
        try {
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              bytesEmitted += value.byteLength;
              controller.enqueue(value);
            }
          }
        } finally {
          reader.releaseLock();
          if (activeStdoutReader === reader) activeStdoutReader = null;
          cancelStderrDrain?.();
          cancelStderrDrain = null;
          if (activeProc === proc) {
            terminateChildProcess(proc);
            activeProc = null;
          }
        }
        await proc.exited.catch(() => 1);
        return bytesEmitted;
      };

      try {
        const emitted = await runEncoder(primaryEncoder);
        if (!stopped && emitted === 0 && primaryEncoder !== "libx264") {
          await runEncoder("libx264");
        }
      } catch (err) {
        if (!stopped && !streamClosed) {
          streamClosed = true;
          controller.error(err);
          return;
        }
      } finally {
        cleanupProc();
        closeOnce();
      }
    },
    cancel() {
      stop();
    },
  });

  return {
    stream,
    get encoder() {
      return activeEncoder;
    },
    stop,
  };
}
