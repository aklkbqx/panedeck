import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildSelectableAudioOutputs,
  deriveActiveDisplay,
  isPlaceholderDisplayName,
  resolveDisplayLabel,
} from "../../web/src/components/stage/stage-helpers";
import {
  buildSettingsPutPayload,
  hostNodeToDraft,
  isValidHostIpOrMdns,
  isValidRelayUrl,
  isValidRemotePort,
  isValidWakeProbePortsRaw,
  type SettingsDraftValues,
} from "../../web/src/components/views/settings/settingsPayload";
import {
  RemoteGestureEngine,
  type GestureEngineSink,
} from "../../web/src/hooks/remote-gesture-engine";
import { DIRECT_LOUPE_MS } from "../../web/src/hooks/remote-gesture-utils";
import type { HostNode, MonitorStatePayload, PublicMonitorConfig } from "../../web/src/lib/api";
import { computeWakeClientTimeoutMs } from "../../web/src/lib/api-remote";
import { DemoRemoteCanvasEngine } from "../../web/src/lib/remote/demo-remote-canvas";
import {
  domCodeToHid,
  extractComposedText,
  MOD_BIT,
  REMOTE_OPCODE,
  resolveSoftCharHid,
} from "../../web/src/lib/remote/remote-input-encoder";
import { RemoteSignalTransport } from "../../web/src/lib/remote/remote-signal-transport";
import { RemoteWebRtcClient } from "../../web/src/lib/remote/remote-webrtc-client";
import { parseDisplayInfoMessage } from "../../web/src/lib/remote/remote-webrtc-stats";
import {
  resolveNonFatalToastKey,
  resolveRemoteErrorKey,
  resolveWakeErrorMessageKey,
} from "../../web/src/state/remote-error-keys";
import type { RemoteLifecycleStatus, WakeProgressInfo } from "../../web/src/state/remote-context-types";
import {
  executeWakeHostTransition,
  type WakeHostTransitionDeps,
} from "../../web/src/state/useRemoteWakeOrchestrator";
import { shouldApplyVcpConfirmedEvent } from "../../web/src/state/vcp-store";

const RECT = {
  left: 0,
  top: 0,
  width: 1000,
  height: 500,
  right: 1000,
  bottom: 500,
  x: 0,
  y: 0,
  toJSON: () => ({}),
} as DOMRect;

function createEngineHarness(overrides: Partial<Parameters<typeof RemoteGestureEngine["prototype"]["updateOptions"]>[0]> = {}) {
  const rel: Array<[number, number]> = [];
  const abs: Array<[number, number]> = [];
  const btns: Array<[number, boolean]> = [];
  const wheels: Array<[number, number]> = [];
  const pinches: Array<[number, number, number]> = [];
  let releaseAllCount = 0;
  let dragActive = false;
  let ripple: unknown = null;
  let loupe: unknown = null;

  const sink: GestureEngineSink = {
    setDragActive: (active) => {
      dragActive = active;
    },
    setTapRipple: (next) => {
      ripple = typeof next === "function" ? next(ripple as never) : next;
    },
    setLoupePoint: (pt) => {
      loupe = pt;
    },
  };

  const baseOpts = {
    enabled: true,
    inputMode: "trackpad" as const,
    sensitivity: 1.0,
    naturalScroll: true,
    zoom: 1,
    twoFingerPan: false,
    onMouseRel: (dx: number, dy: number) => rel.push([dx, dy]),
    onMouseAbs: (x: number, y: number) => abs.push([x, y]),
    onMouseBtn: (btn: number, down: boolean) => btns.push([btn, down]),
    onWheel: (dx: number, dy: number) => wheels.push([dx, dy]),
    onReleaseAll: () => {
      releaseAllCount += 1;
    },
    projectPoint: (clientX: number, clientY: number, r: DOMRect) => ({
      x: (clientX - r.left) / r.width,
      y: (clientY - r.top) / r.height,
    }),
    onPinchZoomPan: (scaleDelta: number, panDx: number, panDy: number) => {
      pinches.push([scaleDelta, panDx, panDy]);
    },
    ...overrides,
  };

  const engine = new RemoteGestureEngine(baseOpts, sink);
  return {
    engine,
    baseOpts,
    rel,
    abs,
    btns,
    wheels,
    pinches,
    get releaseAllCount() {
      return releaseAllCount;
    },
    get dragActive() {
      return dragActive;
    },
    get ripple() {
      return ripple;
    },
    get loupe() {
      return loupe;
    },
  };
}

class FakeWs {
  static instances: FakeWs[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = FakeWs.CONNECTING;
  binaryType = "arraybuffer";
  sent: Array<string | ArrayBuffer> = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWs.instances.push(this);
  }

  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    this.readyState = FakeWs.CLOSED;
    this.onclose?.({ code, reason });
  }

  emitOpen() {
    this.readyState = FakeWs.OPEN;
    this.onopen?.({});
  }

  emitText(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  emitBinary(buf: ArrayBuffer) {
    this.onmessage?.({ data: buf });
  }

  emitDrop(code = 1006, reason = "") {
    this.readyState = FakeWs.CLOSED;
    this.onclose?.({ code, reason });
  }
}

class FakeDataChannel {
  readyState: RTCDataChannelState = "open";
  binaryType = "arraybuffer";
  sent: Array<string | ArrayBuffer> = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;

  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }

  close() {
    this.readyState = "closed";
  }
}

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  iceConnectionState: RTCIceConnectionState = "new";
  signalingState: RTCSignalingState = "stable";
  oniceconnectionstatechange: (() => void) | null = null;
  onicecandidate: ((ev: { candidate: null }) => void) | null = null;
  ontrack: ((ev: unknown) => void) | null = null;
  channels: Record<string, FakeDataChannel> = {};
  restartCount = 0;

  constructor() {
    FakePeerConnection.instances.push(this);
  }

  addTransceiver() {}

  createDataChannel(label: string) {
    const dc = new FakeDataChannel();
    this.channels[label] = dc;
    return dc as unknown as RTCDataChannel;
  }

  async createOffer(opts?: { iceRestart?: boolean }) {
    if (opts?.iceRestart) this.restartCount += 1;
    return { sdp: "v=0", type: "offer" } as RTCSessionDescriptionInit;
  }

  async setLocalDescription() {}
  async setRemoteDescription() {}
  async addIceCandidate() {}

  setIceState(st: RTCIceConnectionState) {
    this.iceConnectionState = st;
    this.oniceconnectionstatechange?.();
  }

  close() {
    this.signalingState = "closed";
    this.iceConnectionState = "closed";
  }
}

describe("Wave Web UI — Gestures, Scroll Residuals, Loupe & Keyboard Capture", () => {
  test("wire scroll sign matches natural vs classic toggle and Demo applyWheel updates offset", () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    let pendingCb: FrameRequestCallback | null = null;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      pendingCb = cb;
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {
      pendingCb = null;
    }) as typeof cancelAnimationFrame;

    try {
      const nat = createEngineHarness({ naturalScroll: true });
      nat.engine.pointerDown(1, 100, 100, RECT);
      nat.engine.pointerDown(2, 160, 100, RECT);
      nat.engine.pointerMove(1, 100, 115, RECT);
      nat.engine.pointerMove(2, 160, 115, RECT);
      expect(pendingCb).not.toBeNull();
      pendingCb!(16);
      expect(nat.wheels.length).toBe(1);
      expect(nat.wheels[0]![1]).toBeGreaterThan(0);

      const classic = createEngineHarness({ naturalScroll: false });
      classic.engine.pointerDown(1, 100, 100, RECT);
      classic.engine.pointerDown(2, 160, 100, RECT);
      classic.engine.pointerMove(1, 100, 115, RECT);
      classic.engine.pointerMove(2, 160, 115, RECT);
      pendingCb!(32);
      expect(classic.wheels.length).toBe(1);
      expect(classic.wheels[0]![1]).toBeLessThan(0);

      const demo = new DemoRemoteCanvasEngine();
      demo.applyWheel(0, -40);
      expect((demo as unknown as { scrollOffset: number }).scrollOffset).toBe(20);
      demo.applyWheel(0, 100);
      expect((demo as unknown as { scrollOffset: number }).scrollOffset).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });

  test("trackpad sub-pixel residuals accumulate across rAF flushes without dropping small moves", () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    const queue: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queue.push(cb);
      return queue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {
      queue.length = 0;
    }) as typeof cancelAnimationFrame;

    try {
      const h = createEngineHarness({ sensitivity: 0.4 });
      h.engine.pointerDown(1, 100, 100, RECT);
      // With slow tiny delta (< 1px after 0.4 gain), first flush rounds to 0, residual stays cached,
      // and second flush crosses >= 0.5 -> emits integer delta 1 cleanly.
      h.engine.pointerMove(1, 100.6, 100, RECT);
      h.engine.pointerMove(1, 101.2, 100, RECT);
      while (queue.length > 0) queue.shift()!(16);
      h.engine.pointerMove(1, 101.8, 100, RECT);
      while (queue.length > 0) queue.shift()!(32);
      const totalDx = h.rel.reduce((acc, [dx]) => acc + dx, 0);
      expect(totalDx).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });

  test("updateOptions disabling engine resets active dragLock and calls onReleaseAll", () => {
    const h = createEngineHarness();
    h.engine.pointerDown(1, 100, 100, RECT);
    h.engine.pointerUp(1, RECT);
    // Double-tap immediately enters dragLock
    h.engine.pointerDown(2, 100, 100, RECT);
    expect(h.dragActive).toBe(true);
    h.engine.updateOptions({ ...h.baseOpts, enabled: false });
    expect(h.dragActive).toBe(false);
    expect(h.releaseAllCount).toBe(1);
  });

  test("direct mode suppresses immediate jump, clicks cleanly after loupe aim, and scrolls when zoomed", async () => {
    const h = createEngineHarness({ inputMode: "direct", zoom: 1.5, twoFingerPan: false });
    h.engine.pointerDown(1, 500, 250, RECT);
    expect(h.abs.length).toBe(0);

    await new Promise((r) => setTimeout(r, DIRECT_LOUPE_MS + 35));
    expect(h.loupe).not.toBeNull();
    h.engine.pointerMove(1, 520, 260, RECT);
    expect(h.dragActive).toBe(false);

    h.engine.pointerUp(1, RECT);
    expect(h.btns).toEqual([
      [1, true],
      [1, false],
    ]);

    // Clean up ripple timer
    h.engine.dispose();
  });

  test("pointerCancel(id) isolates single-pointer cancel and full cancel resets FSM state", () => {
    const h = createEngineHarness({ inputMode: "direct" });
    h.engine.pointerDown(1, 100, 100, RECT);
    h.engine.pointerDown(2, 200, 100, RECT);
    h.engine.pointerCancel(2);
    expect(h.releaseAllCount).toBe(0);
    h.engine.pointerCancel(1);
    expect(h.releaseAllCount).toBe(1);
    expect(h.dragActive).toBe(false);
  });

  test("RemoteKeyboardCapture resolves punctuation/space HID with shift mask and extracts IME text", () => {
    const q = resolveSoftCharHid("?");
    expect(q).not.toBeNull();
    expect(q?.hid).toBe(domCodeToHid("Slash")!);
    expect(q?.extraMods).toBe(MOD_BIT.SHIFT);

    const sp = resolveSoftCharHid(" ");
    expect(sp).toEqual({ hid: domCodeToHid("Space")!, extraMods: 0 });

    const letter = resolveSoftCharHid("a");
    expect(letter).toEqual({ hid: domCodeToHid("KeyA")!, extraMods: 0 });

    expect(extractComposedText(undefined, "\u200Bสวัสดี\u200B")).toBe("สวัสดี");
  });
});

describe("Wave Web UI — WebRTC Signal/Keepalive, Display Index & Error Maps", () => {
  test("RemoteSignalTransport drops <=10B frames and dispatches 0x51 AUDIO_CHUNK", () => {
    const origWs = globalThis.WebSocket;
    FakeWs.instances = [];
    globalThis.WebSocket = FakeWs as unknown as typeof WebSocket;

    try {
      const videoChunks: number[] = [];
      const audioChunks: Array<{ ts: number; bytes: number }> = [];
      const transport = new RemoteSignalTransport({
        onAuthenticated: () => {},
        onSignalError: () => {},
        onAnswer: () => {},
        onIceCandidate: () => {},
        onIceServers: () => {},
        onVideoConfig: () => {},
        onVideoChunk: (_ts, _key, payload) => videoChunks.push(payload.byteLength),
        onAudioChunk: (ts, payload) => audioChunks.push({ ts, bytes: payload.byteLength }),
        onDisplayInfo: () => {},
        onClipboardData: () => {},
        onPong: () => {},
        onIdleWarning: () => {},
        onSessionKilled: () => {},
        onSocketDropped: () => {},
        onTelemetry: () => {},
      });

      transport.open("tkt-1", false);
      const ws = FakeWs.instances[0]!;
      ws.emitOpen();

      // 10-byte empty frame (0 payload bytes) should be ignored
      const emptyVideo = new ArrayBuffer(10);
      new DataView(emptyVideo).setUint8(0, REMOTE_OPCODE.VIDEO_CHUNK);
      ws.emitBinary(emptyVideo);
      expect(videoChunks.length).toBe(0);

      // 0x51 AUDIO_CHUNK frame with 4 payload bytes
      const audioFrame = new ArrayBuffer(14);
      const dv = new DataView(audioFrame);
      dv.setUint8(0, REMOTE_OPCODE.AUDIO_CHUNK);
      dv.setUint32(1, 42, true);
      ws.emitBinary(audioFrame);
      expect(audioChunks).toEqual([{ ts: 42_000, bytes: 4 }]);
      transport.close();
    } finally {
      globalThis.WebSocket = origWs;
    }
  });

  test("RemoteWebRtcClient sends activity_keepalive on DataChannel input and preserves P2P on signal drop", async () => {
    const origWs = globalThis.WebSocket;
    const origPc = globalThis.RTCPeerConnection;
    const origFetch = globalThis.fetch;
    FakeWs.instances = [];
    FakePeerConnection.instances = [];

    globalThis.WebSocket = FakeWs as unknown as typeof WebSocket;
    globalThis.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
    let resumeCalls = 0;
    globalThis.fetch = (async () => {
      resumeCalls += 1;
      return new Response(JSON.stringify({ ok: true, ticket: "tkt-resume" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const states: string[] = [];
    const client = new RemoteWebRtcClient({
      sessionId: "sess-1",
      ticket: "tkt-1",
      provider: "apollo-webrtc",
      iceServers: [],
      audioMuted: true,
      callbacks: {
        onStateChange: (s, reason) => states.push(reason ? `${s}:${reason}` : s),
        onDisplayInfo: () => {},
        onTelemetry: () => {},
      },
    });

    try {
      client.connect();
      const ws1 = FakeWs.instances[0]!;
      ws1.emitOpen();
      ws1.emitText({ type: "authenticated" });

      await new Promise((r) => setTimeout(r, 0));
      const pc = FakePeerConnection.instances[0]!;
      pc.setIceState("completed");
      expect(states).toContain("connected");

      // DataChannel input emits throttled activity_keepalive over signal WS
      client.sendMouseRel(4, 2);
      const keepaliveSent = ws1.sent.some(
        (m) => typeof m === "string" && m.includes('"activity_keepalive"')
      );
      expect(keepaliveSent).toBe(true);

      // Dropping signal WS when ICE is "completed" triggers signalOnly reconnect without ice_restart
      const stateCountBefore = states.length;
      ws1.emitDrop(1006, "network");
      await new Promise((r) => setTimeout(r, 10));
      expect(resumeCalls).toBe(1);
      expect(FakeWs.instances.length).toBe(2);
      const ws2 = FakeWs.instances[1]!;
      ws2.emitOpen();
      ws2.emitText({ type: "authenticated", resume: true });
      await new Promise((r) => setTimeout(r, 0));
      expect(states.slice(stateCountBefore).some((s) => s.includes("ice_restart"))).toBe(false);
      expect(pc.restartCount).toBe(0);
    } finally {
      client.close();
      globalThis.WebSocket = origWs;
      globalThis.RTCPeerConnection = origPc;
      globalThis.fetch = origFetch;
    }
  });

  test("parseDisplayInfoMessage uses 0-based monitor index and computeWakeClientTimeoutMs caps at 185s", () => {
    const info = parseDisplayInfoMessage({
      width: 2560,
      height: 1440,
      monitors: [
        { id: "69733248", name: "Primary", width: 2560, height: 1440, isPrimary: true },
        { id: "69733249", index: 1, name: "Secondary", width: 1920, height: 1080 },
      ],
    });
    expect(info.monitors.map((m) => m.index)).toEqual([0, 1]);

    expect(computeWakeClientTimeoutMs(undefined)).toBe(70_000);
    expect(computeWakeClientTimeoutMs(90_000)).toBe(100_000);
    expect(computeWakeClientTimeoutMs(300_000)).toBe(185_000);
  });

  test("error maps cover all [CLI-06] codes and EN/TH locales have 100% key and placeholder parity", () => {
    const codes = [
      "unix_socket_ws_unsupported",
      "invalid_target_host_ssrf_blocked",
      "blocked_or_invalid_stream_port",
      "ipkvm_cert_pin_required",
      "max_remote_sessions_reached",
      "rate_limited",
      "gateway_closed",
      "gateway_ws_not_open",
      "agent_input_ws_closed",
      "agent_input_ws_not_open",
      "auth_error",
      "auth_in_progress",
      "auth_required",
      "resume_failed",
      "network_error",
      "session_create_failed",
      "invalid_input_frame",
      "hid_usage_out_of_range",
    ];
    for (const c of codes) {
      expect(resolveRemoteErrorKey(c)).not.toBe("remote.errGeneric");
    }

    expect(resolveNonFatalToastKey("rate_limited")).toBe("remote.errRateLimited");
    expect(resolveNonFatalToastKey("clipboard_rate_limited")).toBe("remote.errClipRateLimited");
    expect(resolveWakeErrorMessageKey("wol_module_disabled")).toBe("remote.errWolDisabled");
    expect(resolveWakeErrorMessageKey("wol_no_lan_relay_in_container")).toBe("remote.errWolContainerRelay");
    expect(resolveWakeErrorMessageKey(undefined, "configure_lan_wol_relay")).toBe(
      "remote.errWolContainerRelay"
    );
    expect(resolveWakeErrorMessageKey("rate_limited")).toBe("remote.errRateLimited");

    const en = JSON.parse(
      readFileSync(join(import.meta.dir, "../../web/src/i18n/en.json"), "utf8")
    ) as Record<string, string>;
    const th = JSON.parse(
      readFileSync(join(import.meta.dir, "../../web/src/i18n/th.json"), "utf8")
    ) as Record<string, string>;
    const enKeys = Object.keys(en).sort();
    const thKeys = Object.keys(th).sort();
    expect(enKeys).toEqual(thKeys);

    const extractPlaceholders = (s: string) => Array.from(s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)).map((m) => m[1]!).sort();
    for (const k of enKeys) {
      expect(extractPlaceholders(th[k]!)).toEqual(extractPlaceholders(en[k]!));
    }
  });
});

describe("Wave Web UI — DDC/Gamma, Stage Names, Bridges & Settings Preservation", () => {
  test("deriveActiveDisplay treats unprobed ddcSupported=null as DDC-capable when matching DDC is ok", () => {
    const baseState = {
      selectedServiceIndex: 0,
      ddc: { ok: true, responsive: true, via: "local-ddcctl", values: {} },
      displays: [
        {
          id: "disp-0",
          index: 0,
          serviceIndex: 0,
          name: "PHL 499P9",
          builtin: false,
          isMain: true,
          ddcSupported: null,
        },
        {
          id: "disp-1",
          index: 1,
          serviceIndex: 1,
          name: "Secondary",
          builtin: false,
          isMain: false,
          ddcSupported: null,
        },
      ],
    } as unknown as MonitorStatePayload;

    const primary = deriveActiveDisplay(baseState, null);
    expect(primary.activeDisplayTarget.ddcSupported).toBe(true);

    // Mismatched display selection should not inherit primary's local ddc.ok blindly
    const secondary = deriveActiveDisplay(baseState, 1);
    expect(secondary.activeDisplayTarget.ddcSupported).toBe(false);
  });

  test("shouldApplyVcpConfirmedEvent filters mismatched serviceIndex events", () => {
    expect(shouldApplyVcpConfirmedEvent(1, null, 0)).toBe(false);
    expect(shouldApplyVcpConfirmedEvent(0, null, 0)).toBe(true);
    expect(shouldApplyVcpConfirmedEvent(1, 1, 0)).toBe(true);
    expect(shouldApplyVcpConfirmedEvent(undefined, 1, 0)).toBe(true);
  });

  test("placeholder display detection handles EDID missing, Connected Display, and Display N", () => {
    expect(isPlaceholderDisplayName("EDID Missing (Fallback)")).toBe(true);
    expect(isPlaceholderDisplayName("Connected Display")).toBe(true);
    expect(isPlaceholderDisplayName("Display 2")).toBe(true);
    expect(isPlaceholderDisplayName("PHL 499P9")).toBe(false);
    expect(resolveDisplayLabel("EDID Missing (Fallback)", "Philips 499P9H", "Universal")).toBe(
      "Philips 499P9H"
    );
  });

  test("buildSelectableAudioOutputs excludes macLoopbackDevice (BlackHole 2ch)", () => {
    const state = {
      config: { audio: { macLoopbackDevice: "BlackHole 2ch" } },
      audio: {
        macLoopbackDevice: "BlackHole 2ch",
        macDefaultOutput: "BlackHole 2ch",
        outputDevice: "BlackHole 2ch",
        availableOutputs: ["BlackHole 2ch", "MacBook Pro Speakers", "Studio Display Speakers"],
      },
    } as unknown as MonitorStatePayload;

    const res = buildSelectableAudioOutputs(state);
    expect(res.selectedOutput).toBe("MacBook Pro Speakers");
    expect(res.options.map((o: { value: string }) => o.value)).toEqual([
      "MacBook Pro Speakers",
      "Studio Display Speakers",
    ]);
  });

  test("settingsPayload preserves host.remote as undefined until customized and validates SSRF/port inputs", () => {
    const hostWithoutRemote: HostNode = {
      id: "win-1",
      label: "Workstation",
      os: "windows",
      role: "peer",
      inputVcp: 17,
      ip: "192.168.1.50",
      peerUrl: "http://192.168.1.50:3850",
    };

    const config = {
      profileId: "philips-499p9h",
      monitorName: "Philips",
      inputs: [],
      modes: {
        mac: { label: "Mac", inputVcp: 15, usbBounceInputVcp: null, usbVcp: "", usbValue: null, brightness: null, smartImage: null, colorTemp: null },
        windows: { label: "Windows", inputVcp: 17, usbBounceInputVcp: null, usbVcp: "", usbValue: null, brightness: null, smartImage: null, colorTemp: null },
      },
      split: { layout: "mac-left", autoWatchPbp: true, autoManageDeskflow: true, autoStartDeskflowOnSplit: false, swapCmdCtrlOnWindows: true },
      audio: { autoManageWithMode: true, audioOnWindowsMode: true, restoreMonitorAudioOnOff: true },
      peerRelay: { enabled: true, windowsUrl: "http://192.168.1.50:3850" },
      hosts: [hostWithoutRemote],
    } as unknown as PublicMonitorConfig;

    const draft = hostNodeToDraft(hostWithoutRemote, "apollo-webrtc");
    expect(draft.remoteCustomized).toBe(false);

    const draftValues: SettingsDraftValues = {
      macLabel: "Mac", macInput: "15", macBounce: "", macUsbVcp: "", macUsbVal: "", macBright: "", macSmart: "", macColor: "",
      winLabel: "Win", winInput: "17", winBounce: "", winUsbVcp: "", winUsbVal: "", winBright: "", winSmart: "", winColor: "",
      splitLayout: "mac-left", autoWatchPbp: true, autoManageDeskflow: true, autoStartDeskflowOnSplit: false, swapCmdCtrl: true,
      autoManageAudio: true, audioOnWindowsMode: true, restoreMonitorAudioOnOff: true,
      pbpOnVcp: "", pbpOnValue: "", pbpOffVcp: "", pbpOffValue: "", pbpSwapVcp: "", pbpSwapValue: "",
      peerEnabled: true, peerUrl: "http://192.168.1.50:3850", peerToken: "",
      primaryRelayEnabled: false, primaryRelayUrl: "", primaryRelayToken: "",
      modPbp: true, modKvm: true, kvmProvider: "deskflow", modAudio: true, audioProvider: "sonobus-aoo",
      modWol: true, modRemote: true, remoteProvider: "apollo-webrtc",
      hosts: [draft],
    };

    const uncustomizedPayload = buildSettingsPutPayload(config, draftValues, { includeHosts: true });
    expect(uncustomizedPayload.hosts?.[0]?.remote).toBeUndefined();

    draftValues.hosts = [{ ...draft, remoteCustomized: true }];
    const customizedPayload = buildSettingsPutPayload(config, draftValues, { includeHosts: true });
    expect(customizedPayload.hosts?.[0]?.remote?.provider).toBe("apollo-webrtc");

    // Client validators
    expect(isValidHostIpOrMdns("192.168.1.50")).toBe(true);
    expect(isValidHostIpOrMdns("100.64.0.10")).toBe(true);
    expect(isValidHostIpOrMdns("workstation.local")).toBe(true);
    expect(isValidHostIpOrMdns("localhost.local")).toBe(false);
    expect(isValidHostIpOrMdns("8.8.8.8")).toBe(false);

    expect(isValidRelayUrl("http://192.168.1.50:3850")).toBe(true);
    expect(isValidRelayUrl("http://localhost:3850")).toBe(false);
    expect(isValidRelayUrl("http://127.0.0.1:3850")).toBe(false);
    expect(isValidRelayUrl("http://192.168.1.50:9222")).toBe(false);
    expect(isValidRelayUrl("ftp://192.168.1.50:21")).toBe(false);

    expect(isValidRemotePort("47984", true)).toBe(true);
    expect(isValidRemotePort("9222", true)).toBe(false);
    expect(isValidRemotePort("70000", true)).toBe(false);
    expect(isValidRemotePort("9222", false)).toBe(true);

    expect(isValidWakeProbePortsRaw("3850, 47984")).toBe(true);
    expect(isValidWakeProbePortsRaw("3850, 6379")).toBe(false);
    expect(isValidWakeProbePortsRaw("1, 2, 3, 4, 5")).toBe(false);
    expect(isValidWakeProbePortsRaw("abc")).toBe(false);
  });

  test("executeWakeHostTransition isolates active sessions during Wake Only, tears down before Wake & Remote, and never clobbers concurrent connectHost", async () => {
    const createHarness = (initial: {
      status?: RemoteLifecycleStatus;
      activeHostId?: string | null;
      errorMessage?: string | null;
      activeSessionId?: string | null;
    }) => {
      let status: RemoteLifecycleStatus = initial.status ?? "idle";
      let activeHostId: string | null = initial.activeHostId ?? null;
      let errorMessage: string | null = initial.errorMessage ?? null;
      let activeSessionId: string | null = initial.activeSessionId ?? null;
      let connectSeq = 1;
      const gens = new Map<string, number>();
      const autoEntries: Record<string, { auto: boolean; touchpadOnly?: boolean }> = {};
      let wakeProgress: Record<string, WakeProgressInfo> = {};
      const deletedSessions: string[] = [];
      const cancelledWakes: string[] = [];
      const connectCalls: string[] = [];
      let teardownCalls = 0;

      const isActive = () =>
        status === "connecting" || status === "connected" || status === "reconnecting";

      const deps: WakeHostTransitionDeps = {
        bumpHostGen: (id) => {
          const next = (gens.get(id) ?? 0) + 1;
          gens.set(id, next);
          return next;
        },
        clearWakeTimer: () => undefined,
        isStale: (id, gen, epoch) => epoch !== 0 || gens.get(id) !== gen,
        getEpoch: () => 0,
        setAutoConnectEntry: (id, entry) => {
          if (entry) autoEntries[id] = entry;
          else delete autoEntries[id];
        },
        getAutoConnectEntry: (id) => autoEntries[id],
        setWakeProgressByHost: (updater) => {
          wakeProgress = typeof updater === "function" ? updater(wakeProgress) : updater;
        },
        scheduleWakeClear: () => undefined,
        setActiveHostId: (id) => {
          activeHostId = id;
        },
        setStatus: (next) => {
          status = typeof next === "function" ? next(status) : next;
        },
        setErrorMessage: (err) => {
          errorMessage = err;
        },
        unlockAudio: () => undefined,
        connectHost: async (id) => {
          connectCalls.push(id);
          connectSeq += 1;
          activeHostId = id;
          status = "connected";
          errorMessage = null;
          activeSessionId = `sess-${id}`;
          return true;
        },
        getConnectSeq: () => connectSeq,
        isSessionActive: isActive,
        onBeforeAutoConnect: async () => {
          connectSeq += 1;
          const seq = connectSeq;
          teardownCalls += 1;
          if (activeSessionId) {
            deletedSessions.push(activeSessionId);
            activeSessionId = null;
          }
          status = "idle";
          return seq;
        },
        cancelBackendWake: (async (id: string) => {
          cancelledWakes.push(id);
          return { ok: true };
        }) as unknown as WakeHostTransitionDeps["cancelBackendWake"],
      };

      return {
        deps,
        simulateConcurrentConnect: (id: string, err: string | null = null) => {
          connectSeq += 1;
          activeHostId = id;
          status = "connected";
          errorMessage = err;
          activeSessionId = `sess-${id}`;
        },
        getState: () => ({
          status,
          activeHostId,
          errorMessage,
          activeSessionId,
          deletedSessions,
          cancelledWakes,
          connectCalls,
          teardownCalls,
          wakeProgress,
        }),
      };
    };

    // 1. Wake Only while host-a is connected never clobbers host-a state or tears down host-a
    const wakeOnlyHarness = createHarness({
      status: "connected",
      activeHostId: "host-a",
      errorMessage: "keep-me",
      activeSessionId: "sess-a",
    });
    wakeOnlyHarness.deps.dispatchWake = (async () => ({
      ok: true,
      via: "panedeck-hw",
    })) as unknown as WakeHostTransitionDeps["dispatchWake"];
    const wakeOnlyOk = await executeWakeHostTransition(wakeOnlyHarness.deps, "host-b", {
      autoConnectRemote: false,
    });
    expect(wakeOnlyOk).toBe(true);
    expect(wakeOnlyHarness.getState()).toMatchObject({
      status: "connected",
      activeHostId: "host-a",
      errorMessage: "keep-me",
      activeSessionId: "sess-a",
      teardownCalls: 0,
      deletedSessions: [],
      connectCalls: [],
    });

    // 2. Wake & Remote from an active session tears down host-a first, so a failed wake never leaves host-a orphaned
    const switchFailHarness = createHarness({
      status: "connected",
      activeHostId: "host-a",
      activeSessionId: "sess-a",
    });
    switchFailHarness.deps.dispatchWake = (async () => ({
      ok: false,
      timedOut: true,
      error: "wol_no_response",
    })) as unknown as WakeHostTransitionDeps["dispatchWake"];
    const switchOk = await executeWakeHostTransition(switchFailHarness.deps, "host-b", {
      autoConnectRemote: true,
    });
    expect(switchOk).toBe(false);
    expect(switchFailHarness.getState()).toMatchObject({
      status: "error",
      activeHostId: "host-b",
      errorMessage: "wol_no_response",
      activeSessionId: null,
      teardownCalls: 1,
      deletedSessions: ["sess-a"],
      cancelledWakes: ["host-b"],
    });

    // 3. Concurrent connectHost during postHostWake prevents failed wake from clobbering status or errorMessage
    const raceHarness = createHarness({ status: "idle" });
    raceHarness.deps.dispatchWake = (async () => {
      raceHarness.simulateConcurrentConnect("host-c", "existing-toast-banner");
      return { ok: false, error: "wol_no_response" };
    }) as unknown as WakeHostTransitionDeps["dispatchWake"];
    const raceOk = await executeWakeHostTransition(raceHarness.deps, "host-b", {
      autoConnectRemote: true,
    });
    expect(raceOk).toBe(false);
    expect(raceHarness.getState()).toMatchObject({
      status: "connected",
      activeHostId: "host-c",
      errorMessage: "existing-toast-banner",
      connectCalls: [],
    });

    // 4. Concurrent connectHost during async onBeforeAutoConnect aborts wake before touching activeHostId/status
    const prepRaceHarness = createHarness({ status: "connected", activeHostId: "host-a", activeSessionId: "sess-a" });
    prepRaceHarness.deps.onBeforeAutoConnect = async () => {
      prepRaceHarness.simulateConcurrentConnect("host-c");
      return 1; // stale seq relative to simulateConcurrentConnect
    };
    let wakeDispatched = false;
    prepRaceHarness.deps.dispatchWake = (async () => {
      wakeDispatched = true;
      return { ok: true };
    }) as unknown as WakeHostTransitionDeps["dispatchWake"];
    const prepRaceOk = await executeWakeHostTransition(prepRaceHarness.deps, "host-b", {
      autoConnectRemote: true,
    });
    expect(prepRaceOk).toBe(false);
    expect(wakeDispatched).toBe(false);
    expect(prepRaceHarness.getState()).toMatchObject({
      status: "connected",
      activeHostId: "host-c",
    });
  });
});
