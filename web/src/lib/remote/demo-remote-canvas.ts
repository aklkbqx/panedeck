import type { ExtendedRemoteTelemetryStats } from "../../state/remote-telemetry-store";
import { paintDemoDesktopFrame } from "./demo-remote-painter";
import { HID_KEY } from "./remote-input-encoder";
import type { RemoteDisplayInfo, RemoteMonitorInfo } from "./remote-webrtc-stats";

export type DemoDisplayMonitor = RemoteMonitorInfo;
export type DemoDisplayInfo = RemoteDisplayInfo;

/**
 * Pure in-browser 60fps synthetic workstation desktop for Browser Demo Mode (`/demo/`).
 * Lets visitors test Trackpad acceleration, Direct Touch, 32:9 Quick Region Jump,
 * Virtual-Fit portrait/landscape resize, Sticky Modifiers, Thai/EN keyboard input,
 * Clipboard sync, and Lock-Screen SAS unlock with zero backend.
 */
export class DemoRemoteCanvasEngine {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private rafId: number | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;

  private width = 2560;
  private height = 720;
  private logicalWidth = 5120;
  private logicalHeight = 1440;
  private isVirtual = false;
  private hostLabel = "Peer Workstation";

  private cursorX = 0.25;
  private cursorY = 0.45;
  private mouseDown = false;
  private scrollOffset = 0;
  private lockScreenActive = true;
  private scratchText = "PaneDeck Demo Desktop — tap Keyboard or type here...";
  private clipboardText = "panedeck://demo-clipboard-ready";
  private lastActionLabel = "Ready";
  private frameCounter = 0;
  private onTelemetry?: (stats: Partial<ExtendedRemoteTelemetryStats>) => void;
  private onDisplayInfo?: (info: DemoDisplayInfo) => void;

  constructor(opts?: {
    hostLabel?: string;
    virtualDisplay?: boolean;
    onTelemetry?: (stats: Partial<ExtendedRemoteTelemetryStats>) => void;
    onDisplayInfo?: (info: DemoDisplayInfo) => void;
  }) {
    if (opts?.hostLabel) this.hostLabel = opts.hostLabel;
    if (opts?.virtualDisplay) {
      this.isVirtual = true;
      this.logicalWidth = 1080;
      this.logicalHeight = 1920;
      this.width = 720;
      this.height = 1280;
      this.cursorX = 0.5;
      this.cursorY = 0.45;
    }
    this.onTelemetry = opts?.onTelemetry;
    this.onDisplayInfo = opts?.onDisplayInfo;
  }

  attachCanvas(canvas: HTMLCanvasElement | null): void {
    this.detach();
    if (!canvas) return;
    this.canvas = canvas;
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.emitDisplayInfo();
    this.startLoop();
  }

  detach(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.canvas = null;
    this.ctx = null;
  }

  resize(reqWidth: number, reqHeight: number, mode: "virtual-fit" | "native"): void {
    if (mode === "virtual-fit") {
      this.isVirtual = true;
      this.logicalWidth = Math.max(640, Math.min(2560, Math.round(reqWidth / 8) * 8));
      this.logicalHeight = Math.max(640, Math.min(2560, Math.round(reqHeight / 8) * 8));
      const scale = Math.min(1, 1280 / Math.max(this.logicalWidth, this.logicalHeight));
      this.width = Math.max(320, Math.round((this.logicalWidth * scale) / 2) * 2);
      this.height = Math.max(320, Math.round((this.logicalHeight * scale) / 2) * 2);
    } else {
      this.isVirtual = false;
      this.logicalWidth = 5120;
      this.logicalHeight = 1440;
      this.width = 2560;
      this.height = 720;
    }
    if (this.canvas) {
      this.canvas.width = this.width;
      this.canvas.height = this.height;
    }
    this.emitDisplayInfo();
  }

  getDisplayInfo(): DemoDisplayInfo {
    return {
      width: this.logicalWidth,
      height: this.logicalHeight,
      isVirtual: this.isVirtual,
      monitors: [
        {
          id: "0",
          index: 0,
          label: this.isVirtual ? "SudoVDA Virtual" : "PHL 499P9 (32:9)",
          width: this.logicalWidth,
          height: this.logicalHeight,
          primary: true,
        },
      ],
      lockScreenActive: this.lockScreenActive,
    };
  }

  getCursorNorm(): { x: number; y: number } {
    return { x: this.cursorX, y: this.cursorY };
  }

  applyMouseRel(dx: number, dy: number): void {
    const scaleX = 1 / Math.max(640, this.logicalWidth * 0.45);
    const scaleY = 1 / Math.max(480, this.logicalHeight * 0.45);
    this.cursorX = Math.max(0, Math.min(1, this.cursorX + dx * scaleX));
    this.cursorY = Math.max(0, Math.min(1, this.cursorY + dy * scaleY));
  }

  applyMouseAbs(xNorm: number, yNorm: number): void {
    this.cursorX = Math.max(0, Math.min(1, xNorm));
    this.cursorY = Math.max(0, Math.min(1, yNorm));
  }

  applyMouseBtn(btn: number, down: boolean): void {
    this.mouseDown = down;
    if (down) {
      if (this.lockScreenActive) {
        this.lockScreenActive = false;
        this.lastActionLabel = "Unlocked Demo Session";
        this.emitDisplayInfo();
        return;
      }
      this.lastActionLabel = btn === 3 ? "Right Click" : btn === 2 ? "Middle Click" : "Left Click";
    }
  }

  applyWheel(_dx: number, dy: number): void {
    this.scrollOffset = Math.max(0, Math.min(480, this.scrollOffset + dy * 0.5));
    this.lastActionLabel = `Scroll ${Math.round(this.scrollOffset)}px`;
  }

  applyText(text: string): void {
    if (!text) return;
    if (this.lockScreenActive) {
      this.lockScreenActive = false;
      this.emitDisplayInfo();
    }
    this.scratchText = (this.scratchText + text).slice(-280);
    this.lastActionLabel = `UTF-8 Input (${text.length}c)`;
  }

  applyKey(hidCode: number, down: boolean): void {
    if (!down) return;
    if (hidCode === HID_KEY.BACKSPACE) {
      this.scratchText = this.scratchText.slice(0, -1);
      this.lastActionLabel = "Backspace";
    } else if (hidCode === HID_KEY.ENTER) {
      this.scratchText = (this.scratchText + "\n").slice(-280);
      this.lastActionLabel = "Enter";
    } else if (hidCode === HID_KEY.ESCAPE) {
      this.lastActionLabel = "Escape";
    } else if (hidCode === HID_KEY.TAB) {
      this.scratchText = (this.scratchText + "  ").slice(-280);
      this.lastActionLabel = "Tab";
    } else {
      this.lastActionLabel = `HID 0x${hidCode.toString(16).toUpperCase()}`;
    }
  }

  applyCombo(hidCodes: number[]): void {
    if (
      hidCodes.includes(HID_KEY.CONTROL_LEFT) &&
      hidCodes.includes(HID_KEY.ALT_LEFT) &&
      hidCodes.includes(HID_KEY.DELETE)
    ) {
      this.lockScreenActive = false;
      this.lastActionLabel = "Ctrl+Alt+Del (SAS)";
      this.emitDisplayInfo();
      return;
    }
    if (
      hidCodes.includes(HID_KEY.L) &&
      (hidCodes.includes(HID_KEY.META_LEFT) || hidCodes.includes(HID_KEY.CONTROL_LEFT))
    ) {
      this.lockScreenActive = true;
      this.lastActionLabel = "Locked Screen";
      this.emitDisplayInfo();
      return;
    }
    this.lastActionLabel = `Combo (${hidCodes.length} keys)`;
  }

  setClipboard(text: string): void {
    this.clipboardText = text;
    this.lastActionLabel = `Clipboard <- Phone (${text.length}c)`;
  }

  getClipboard(): string {
    return this.clipboardText;
  }

  private emitDisplayInfo(): void {
    this.onDisplayInfo?.(this.getDisplayInfo());
  }

  private startLoop(): void {
    const draw = () => {
      if (this.ctx) {
        this.frameCounter++;
        paintDemoDesktopFrame(this.ctx, {
          width: this.width,
          height: this.height,
          logicalWidth: this.logicalWidth,
          logicalHeight: this.logicalHeight,
          hostLabel: this.hostLabel,
          cursorX: this.cursorX,
          cursorY: this.cursorY,
          mouseDown: this.mouseDown,
          scrollOffset: this.scrollOffset,
          lockScreenActive: this.lockScreenActive,
          scratchText: this.scratchText,
          clipboardText: this.clipboardText,
          lastActionLabel: this.lastActionLabel,
          frameCounter: this.frameCounter,
        });
      }
      this.rafId = requestAnimationFrame(draw);
    };
    this.rafId = requestAnimationFrame(draw);

    this.statsTimer = setInterval(() => {
      const jitter = 0.4 + (this.frameCounter % 5) * 0.15;
      this.onTelemetry?.({
        rttMs: 12 + (this.frameCounter % 4),
        fps: 60,
        decodeMs: 1.8,
        encodeMs: 2.4,
        jitterMs: Number(jitter.toFixed(1)),
        bitrateKbps: this.isVirtual ? 6800 : 12400,
        codec: "HEVC (Demo)",
        packetLossPct: 0,
        transport: "demo",
        iceState: "connected",
        resolution: `${this.logicalWidth}x${this.logicalHeight}`,
        virtualDisplayActive: this.isVirtual,
        audioUnlocked: true,
        audioMuted: true,
        rendererBackend: "demo",
      });
    }, 1000);
  }
}
