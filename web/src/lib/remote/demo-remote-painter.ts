/**
 * Canvas2D drawing routines for the synthetic Demo Remote Workstation desktop (`/demo/`).
 */

export interface DemoFrameState {
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  hostLabel: string;
  cursorX: number;
  cursorY: number;
  mouseDown: boolean;
  scrollOffset: number;
  lockScreenActive: boolean;
  scratchText: string;
  clipboardText: string;
  lastActionLabel: string;
  frameCounter: number;
}

function drawWallpaper(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, "#0b0d13");
  grad.addColorStop(0.5, "#111520");
  grad.addColorStop(1, "#0d1119");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = "rgba(244, 245, 247, 0.035)";
  ctx.lineWidth = 1;
  const grid = Math.max(48, Math.round(Math.min(w, h) / 14));
  for (let x = grid; x < w; x += grid) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let y = grid; y < h; y += grid) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
}

function drawWindowCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  title: string,
  scratchText: string | null,
  frameCounter: number
): void {
  ctx.fillStyle = "#141720";
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 14);
  ctx.fill();

  ctx.fillStyle = "#1b1f2b";
  ctx.beginPath();
  ctx.roundRect(x, y, w, 38, [14, 14, 0, 0]);
  ctx.fill();

  ctx.fillStyle = "#caa278";
  ctx.beginPath();
  ctx.arc(x + 20, y + 19, 5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#f4f5f7";
  ctx.font = "600 13px monospace";
  ctx.fillText(title, x + 36, y + 23);

  if (scratchText === null) return;
  ctx.fillStyle = "#b2b6c2";
  ctx.font = "400 15px monospace";
  const lines = scratchText.split("\n");
  let lineY = y + 72;
  const maxChars = Math.max(20, Math.floor((w - 48) / 9.2));
  for (const raw of lines) {
    for (let i = 0; i < Math.max(1, raw.length); i += maxChars) {
      if (lineY > y + h - 24) break;
      ctx.fillText(raw.slice(i, i + maxChars), x + 24, lineY);
      lineY += 24;
    }
  }
  if (Math.floor(frameCounter / 30) % 2 === 0 && lineY <= y + h - 18) {
    ctx.fillStyle = "#caa278";
    ctx.fillRect(x + 24, lineY - 14, 9, 16);
  }
}

function drawLogWindow(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  title: string,
  clipboardText: string,
  scrollOffset: number,
  frameCounter: number
): void {
  drawWindowCard(ctx, x, y, w, h, title, null, frameCounter);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x + 16, y + 48, w - 32, h - 60);
  ctx.clip();

  ctx.font = "400 13px monospace";
  const rows = [
    "[stream] transport=demo · 60fps · zero-backend",
    "[region] Use Left 50% / Right 50% / Full / 1:1",
    "[input]  Trackpad acceleration active · 2-finger pan scrolls",
    `[clip]   ${clipboardText.slice(0, 48)}`,
    "[wol]    Wake-on-LAN & Power state simulated",
    "[audio]  48 kHz Opus low-delay ready",
    "[ime]    UTF-8 / Thai composition supported via 0x12",
    "[sec]    Zero OS passwords · Step-Up gated",
    "[handover] 30s warm ICE restart grace enabled",
    "[wake]   Screen Wake Lock managed automatically",
  ];

  let rowY = y + 70 - (scrollOffset % 160);
  for (let i = 0; i < rows.length * 2; i++) {
    ctx.fillStyle = i % 2 === 0 ? "#7bb395" : "#a2a9b8";
    ctx.fillText(rows[i % rows.length]!, x + 22, rowY);
    rowY += 26;
  }
  ctx.restore();
}

function drawTaskbarAndOverlays(ctx: CanvasRenderingContext2D, st: DemoFrameState, isWide: boolean): void {
  const { width: w, height: h } = st;
  const barH = 44;
  ctx.fillStyle = "rgba(9, 10, 12, 0.92)";
  ctx.fillRect(0, h - barH, w, barH);
  ctx.fillStyle = "#caa278";
  ctx.beginPath();
  ctx.roundRect(16, h - 32, 20, 20, 5);
  ctx.fill();
  ctx.fillStyle = "#f4f5f7";
  ctx.font = "600 13px monospace";
  ctx.fillText(`PaneDeck Demo · ${st.logicalWidth}x${st.logicalHeight} · ${st.lastActionLabel}`, 48, h - 17);
  const clock = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  ctx.fillStyle = "#a2a9b8";
  ctx.fillText(clock, w - 92, h - 17);

  if (st.lockScreenActive) {
    ctx.fillStyle = "rgba(6, 7, 10, 0.76)";
    ctx.fillRect(0, 0, w, h);
    const cx = isWide ? w * 0.25 : w * 0.5;
    const cy = h * 0.45;
    ctx.fillStyle = "#f4f5f7";
    ctx.textAlign = "center";
    ctx.font = "600 32px sans-serif";
    ctx.fillText(clock, cx, cy - 28);
    ctx.font = "500 16px sans-serif";
    ctx.fillStyle = "#caa278";
    ctx.fillText("Simulated Lock Screen", cx, cy + 8);
    ctx.font = "400 13px monospace";
    ctx.fillStyle = "#b2b6c2";
    ctx.fillText("Tap anywhere, press Keyboard, or send Ctrl+Alt+Del to unlock", cx, cy + 36);
    ctx.textAlign = "left";
  }

  ctx.save();
  ctx.translate(st.cursorX * w, st.cursorY * h);
  ctx.fillStyle = st.mouseDown ? "#caa278" : "#f4f5f7";
  ctx.strokeStyle = "#090a0c";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 22);
  ctx.lineTo(6, 17);
  ctx.lineTo(11, 26);
  ctx.lineTo(15, 24);
  ctx.lineTo(10, 15);
  ctx.lineTo(17, 15);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

export function paintDemoDesktopFrame(ctx: CanvasRenderingContext2D, st: DemoFrameState): void {
  const { width: w, height: h } = st;
  drawWallpaper(ctx, w, h);
  const isWide = w / h >= 2.1;
  if (isWide) {
    ctx.strokeStyle = "rgba(202, 162, 120, 0.28)";
    ctx.setLineDash([8, 8]);
    ctx.beginPath();
    ctx.moveTo(w / 2, 24);
    ctx.lineTo(w / 2, h - 64);
    ctx.stroke();
    ctx.setLineDash([]);
    drawWindowCard(ctx, 48, 48, w / 2 - 96, h - 140, "LEFT 50% · Interactive Scratchpad", st.scratchText, st.frameCounter);
    drawLogWindow(ctx, w / 2 + 48, 48, w / 2 - 96, h - 140, "RIGHT 50% · Scrollable Telemetry", st.clipboardText, st.scrollOffset, st.frameCounter);
  } else {
    const pad = Math.round(w * 0.05);
    const topH = Math.round((h - 110) * 0.56);
    drawWindowCard(ctx, pad, pad, w - pad * 2, topH, `${st.hostLabel} · Virtual Fit`, st.scratchText, st.frameCounter);
    drawLogWindow(ctx, pad, pad + topH + 20, w - pad * 2, Math.max(140, h - topH - pad * 2 - 80), "Scrollable Console & Clipboard", st.clipboardText, st.scrollOffset, st.frameCounter);
  }
  drawTaskbarAndOverlays(ctx, st, isWide);
}
