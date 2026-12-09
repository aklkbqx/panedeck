import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  RemoteSignalTransport,
  type RemoteSignalHandlers,
  type SocketDroppedInfo,
} from "../../web/src/lib/remote/remote-signal-transport";
import {
  RemoteWebRtcClient,
  type RemoteClientConnectionState,
} from "../../web/src/lib/remote/remote-webrtc-client";
import {
  resolveKillToastKey,
  resolveNonFatalToastKey,
  resolveRemoteErrorKey,
  type RemoteErrorMessageKey,
} from "../../web/src/state/remote-error-keys";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const EN_DICT = JSON.parse(readFileSync(join(REPO_ROOT, "web", "src", "i18n", "en.json"), "utf8")) as Record<
  string,
  string
>;
const TH_DICT = JSON.parse(readFileSync(join(REPO_ROOT, "web", "src", "i18n", "th.json"), "utf8")) as Record<
  string,
  string
>;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = "blob";
  readyState = FakeWebSocket.CONNECTING;
  sent: Array<string | ArrayBuffer | Uint8Array> = [];
  closedWith: { code?: number; reason?: string } | null = null;

  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

const OriginalWebSocket = globalThis.WebSocket;

function installFakeWebSocket(): void {
  FakeWebSocket.instances = [];
  (globalThis as unknown as { WebSocket: typeof FakeWebSocket }).WebSocket = FakeWebSocket;
}

afterEach(() => {
  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = OriginalWebSocket;
  FakeWebSocket.instances = [];
});

function createRecordingHandlers() {
  const events = {
    authenticated: [] as boolean[],
    authTransports: [] as Array<string | undefined>,
    transportChanges: [] as string[],
    signalErrors: [] as string[],
    nonFatalErrors: [] as string[],
    killed: [] as string[],
    dropped: [] as SocketDroppedInfo[],
  };
  const handlers: RemoteSignalHandlers = {
    onAuthenticated: (isResume, transport) => {
      events.authenticated.push(isResume);
      events.authTransports.push(transport);
    },
    onTransportChanged: (transport) => events.transportChanges.push(transport),
    onSignalError: (reason) => events.signalErrors.push(reason),
    onNonFatalError: (reason) => events.nonFatalErrors.push(reason),
    onAnswer: () => undefined,
    onIceCandidate: () => undefined,
    onIceServers: () => undefined,
    onVideoConfig: () => undefined,
    onVideoChunk: () => undefined,
    onDisplayInfo: () => undefined,
    onClipboardData: () => undefined,
    onPong: () => undefined,
    onIdleWarning: () => undefined,
    onSessionKilled: (reason) => events.killed.push(reason),
    onSocketDropped: (info) => events.dropped.push(info),
    onTelemetry: () => undefined,
  };
  return { events, handlers };
}

describe("Web Remote Error Key Resolution & Bilingual Parity", () => {
  it("maps exact backend error codes to valid EN & TH i18n keys", () => {
    const cases: Array<[string | null, RemoteErrorMessageKey]> = [
      ["host_offline", "remote.errHostOffline"],
      ["host_session_active", "remote.errSessionConflict"],
      ["step_up_required", "remote.errStepUpCancelled"],
      ["remote_gateway_not_configured", "remote.gatewayNotConfiguredHint"],
      ["rdp_sidecar_not_configured", "remote.gatewayNotConfiguredHint"],
      ["gateway_ws_url_unavailable", "remote.gatewayNotConfiguredHint"],
      ["rdp_ws_url_unavailable", "remote.gatewayNotConfiguredHint"],
      ["ipkvm_ws_url_unavailable", "remote.gatewayNotConfiguredHint"],
      ["remote_module_disabled", "remote.errProviderUnavailable"],
      ["remote_disabled_for_host", "remote.errProviderUnavailable"],
      ["provider_not_registered", "remote.errProviderUnavailable"],
      ["agent_input_opt_in_disabled", "remote.touchpadNotReadyHint"],
      ["agent_peer_url_not_configured", "remote.touchpadNotReadyHint"],
      ["agent_peer_url_invalid_or_missing", "remote.touchpadNotReadyHint"],
      ["agent_relay_token_missing", "remote.touchpadNotReadyHint"],
      ["ticket_invalid_or_used", "remote.errInvalidTicket"],
      ["ticket_expired", "remote.errInvalidTicket"],
      ["ticket_session_mismatch", "remote.errInvalidTicket"],
      ["remote_session_not_found", "remote.errInvalidTicket"],
      ["session_closed", "remote.errInvalidTicket"],
      ["session_closed_during_open", "remote.errInvalidTicket"],
      ["bearer_blocked_in_tunnel", "remote.errSignalConnect"],
      ["bearer_token_rotated", "remote.errSignalConnect"],
      ["cross_site_blocked", "remote.errSignalConnect"],
      ["origin_required", "remote.errSignalConnect"],
      ["session_owner_mismatch", "remote.errSessionRevoked"],
      ["session_hard_expired", "remote.errSessionExpired"],
      ["grace_window_expired", "remote.errSessionExpired"],
      ["pause_window_expired", "remote.errSessionExpired"],
      ["max_resumes_exceeded", "remote.errSessionExpired"],
      [null, "remote.errGeneric"],
      ["some_unknown_future_code", "remote.errGeneric"],
    ];

    for (const [code, expected] of cases) {
      const resolved = resolveRemoteErrorKey(code);
      expect(resolved).toBe(expected);
      expect(EN_DICT[resolved]).toBeTruthy();
      expect(TH_DICT[resolved]).toBeTruthy();
    }

    for (const nonFatal of [
      "clipboard_not_supported",
      "clipboard_rate_limited",
      "rate_limited",
      "clipboard_too_large",
      "clipboard_text_required",
      "forbidden_control_char",
      "invalid_clipboard_text",
      "clipboard_failed",
      "input_rate_limited",
      "agent_input_send_failed",
      "unknown_nonfatal",
    ]) {
      const key = resolveNonFatalToastKey(nonFatal);
      expect(EN_DICT[key]).toBeTruthy();
      expect(TH_DICT[key]).toBeTruthy();
    }

    for (const killReason of ["idle_timeout", "session_expired", "session_takeover", "session_revoked", "other"]) {
      const key = resolveKillToastKey(killReason);
      expect(EN_DICT[key]).toBeTruthy();
      expect(TH_DICT[key]).toBeTruthy();
    }
  });
});

describe("RemoteSignalTransport Error Classification & Close Codes", () => {
  it("authenticates via first-frame JSON (never URL ticket) and keeps pre-auth errors fatal", () => {
    installFakeWebSocket();
    const { events, handlers } = createRecordingHandlers();
    const transport = new RemoteSignalTransport(handlers);

    transport.open("tkt_secret_123", false);
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).not.toContain("tkt_secret_123");
    expect(ws.url).not.toContain("ticket=");

    ws.emitOpen();
    expect(JSON.parse(String(ws.sent[0]))).toEqual({ type: "auth", ticket: "tkt_secret_123" });

    // Pre-auth validation error must be fatal
    ws.emitJson({ type: "error", error: "clipboard_too_large" });
    expect(events.signalErrors).toEqual(["clipboard_too_large"]);
    expect(events.nonFatalErrors).toEqual([]);
  });

  it("treats post-auth validation/command errors as non-fatal while keeping lifecycle errors fatal", () => {
    installFakeWebSocket();
    const { events, handlers } = createRecordingHandlers();
    const transport = new RemoteSignalTransport(handlers);

    transport.open("tkt_ok", false);
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    ws.emitJson({ type: "authenticated" });
    expect(events.authenticated).toEqual([false]);

    const nonFatalErrors = [
      "clipboard_too_large",
      "clipboard_text_required",
      "forbidden_control_char",
      "invalid_clipboard_text",
      "input_rate_limited",
      "text_utf8_length_exceeded",
      "hid_usage_out_of_range",
      "agent_input_send_failed",
    ];
    for (const err of nonFatalErrors) {
      ws.emitJson({ type: "error", error: err });
    }
    expect(events.nonFatalErrors).toEqual(nonFatalErrors);
    expect(events.signalErrors).toEqual([]);

    ws.emitJson({ type: "error", error: "session_hard_expired" });
    ws.emitJson({ type: "error", error: "grace_window_expired" });
    expect(events.signalErrors).toEqual(["session_hard_expired", "grace_window_expired"]);
  });

  it("maps terminal WS close codes and tracks wasAuthenticated on unexpected drops", () => {
    installFakeWebSocket();
    const { events, handlers } = createRecordingHandlers();
    const transport = new RemoteSignalTransport(handlers);

    transport.open("tkt_1", false);
    FakeWebSocket.instances[0]!.emitClose(1006, "");
    expect(events.dropped[0]).toEqual({ code: 1006, reason: "", wasAuthenticated: false });

    transport.open("tkt_2", false);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    ws2.emitJson({ type: "authenticated" });
    ws2.emitClose(1006, "");
    expect(events.dropped[1]).toEqual({ code: 1006, reason: "", wasAuthenticated: true });

    transport.open("tkt_3", false);
    FakeWebSocket.instances[2]!.emitClose(4401, "ticket_expired");
    expect(events.signalErrors).toContain("ticket_expired");

    transport.open("tkt_4", false);
    FakeWebSocket.instances[3]!.emitClose(4401, "session_revoked");
    transport.open("tkt_5", false);
    FakeWebSocket.instances[4]!.emitClose(4409, "");
    transport.open("tkt_6", false);
    FakeWebSocket.instances[5]!.emitClose(4410, "");
    transport.open("tkt_7", false);
    FakeWebSocket.instances[6]!.emitClose(4411, "");
    expect(events.killed).toEqual(["session_revoked", "session_takeover", "idle_timeout", "session_expired"]);
  });
});

describe("RemoteWebRtcClient Touchpad Session & Non-Fatal Clipboard Handling", () => {
  it("resolves pending requestClipboard immediately on non-fatal errors without tearing down the session", async () => {
    installFakeWebSocket();
    const states: Array<{ state: RemoteClientConnectionState; reason?: string }> = [];
    const nonFatal: string[] = [];

    const client = new RemoteWebRtcClient({
      sessionId: "rsess_test_1",
      ticket: "tkt_touchpad",
      provider: "touchpad-only",
      iceServers: [],
      audioMuted: true,
      callbacks: {
        onStateChange: (state, reason) => states.push({ state, reason }),
        onNonFatalError: (reason) => nonFatal.push(reason),
        onDisplayInfo: () => undefined,
        onTelemetry: () => undefined,
      },
    });

    try {
      client.connect();
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      ws.emitJson({ type: "authenticated" });
      expect(states.at(-1)?.state).toBe("connected");

      const clipPromise = client.requestClipboardGet();
      ws.emitJson({ type: "error", error: "forbidden_control_char" });
      expect(await clipPromise).toBeNull();
      expect(nonFatal).toEqual(["forbidden_control_char"]);
      expect(states.some((s) => s.state === "error" || s.state === "closed")).toBe(false);

      // Fatal post-auth error must transition to error and close cleanly
      ws.emitJson({ type: "error", error: "session_closed" });
      expect(states.some((s) => s.state === "error" && s.reason === "session_closed")).toBe(true);
    } finally {
      client.close();
    }
  });

  it("resumes dead signaling socket on foreground visibilitychange", async () => {
    installFakeWebSocket();
    const gObj = globalThis as unknown as Record<string, unknown>;
    const hadDoc = "document" in gObj;
    const origDoc = gObj.document;
    const hadWin = "window" in gObj;
    const origWin = gObj.window;
    const origFetch = globalThis.fetch;

    const docListeners = new Map<string, Set<() => void>>();
    const mockDoc = {
      visibilityState: "visible",
      cookie: "",
      addEventListener(type: string, fn: () => void) {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
      emit(type: string) {
        for (const fn of docListeners.get(type) ?? []) fn();
      },
    };
    const mockWin = {
      location: { pathname: "/", search: "", origin: "http://127.0.0.1:3190" },
      addEventListener() {},
      removeEventListener() {},
    };
    const fetchCalls: string[] = [];
    gObj.document = mockDoc;
    gObj.window = mockWin;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push(url);
      return {
        status: 200,
        text: async () =>
          JSON.stringify({ ok: true, sessionId: "rsess_vis_1", ticket: "tkt_vis_resume", iceServers: [] }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const states: Array<{ state: RemoteClientConnectionState; reason?: string }> = [];
    const client = new RemoteWebRtcClient({
      sessionId: "rsess_vis_1",
      ticket: "tkt_vis_1",
      provider: "touchpad-only",
      iceServers: [],
      audioMuted: true,
      callbacks: {
        onStateChange: (state, reason) => states.push({ state, reason }),
        onDisplayInfo: () => undefined,
        onTelemetry: () => undefined,
      },
    });

    try {
      client.connect();
      const ws0 = FakeWebSocket.instances[0]!;
      ws0.emitOpen();
      ws0.emitJson({ type: "authenticated" });
      expect(states.at(-1)?.state).toBe("connected");

      // Background and simulate silent socket drop while hidden (no onclose delivered)
      mockDoc.visibilityState = "hidden";
      mockDoc.emit("visibilitychange");
      ws0.readyState = FakeWebSocket.CLOSED;

      // Return to foreground: sendJson("stream_resume") fails so client must resume session
      mockDoc.visibilityState = "visible";
      mockDoc.emit("visibilitychange");

      for (let i = 0; i < 20 && FakeWebSocket.instances.length < 2; i++) {
        await Promise.resolve();
      }
      expect(fetchCalls.some((u) => u.endsWith("/api/remote/sessions/rsess_vis_1/resume"))).toBe(true);
      expect(FakeWebSocket.instances.length).toBe(2);

      const ws1 = FakeWebSocket.instances[1]!;
      ws1.emitOpen();
      expect(JSON.parse(String(ws1.sent[0]))).toEqual({ type: "auth", ticket: "tkt_vis_resume" });
    } finally {
      client.close();
      globalThis.fetch = origFetch;
      if (hadDoc) gObj.document = origDoc;
      else delete gObj.document;
      if (hadWin) gObj.window = origWin;
      else delete gObj.window;
    }
  });
});

describe("remote-decode.worker async init / close race", () => {
  it("disposes late WebGPU renderer and suppresses ready when closed before init resolves", async () => {
    const gObj = globalThis as unknown as Record<string, unknown>;
    const origSelfDesc = Object.getOwnPropertyDescriptor(globalThis, "self");
    const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const origPostMessage = gObj.postMessage;
    const origOnMessage = gObj.onmessage;

    const posted: Array<Record<string, unknown>> = [];
    const workerSelf: Record<string, unknown> = {
      postMessage: (msg: Record<string, unknown>) => posted.push(msg),
      onmessage: null,
    };

    let selfReplaced = false;
    try {
      Object.defineProperty(globalThis, "self", { value: workerSelf, configurable: true, writable: true });
      selfReplaced = true;
    } catch {
      gObj.postMessage = workerSelf.postMessage;
    }

    let destroyed = false;
    const deferred: {
      resolve?: (adapter: { requestDevice: () => Promise<Record<string, unknown>> } | null) => void;
    } = {};
    const adapterPromise = new Promise<{ requestDevice: () => Promise<Record<string, unknown>> } | null>((resolve) => {
      deferred.resolve = resolve;
    });
    const fakeDevice = {
      lost: new Promise(() => {}),
      queue: { writeBuffer() {}, submit() {} },
      createShaderModule: () => ({}),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createSampler: () => ({}),
      createBuffer: () => ({ destroy() {} }),
      importExternalTexture: () => ({}),
      createBindGroup: () => ({}),
      createCommandEncoder: () => ({
        beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
        finish: () => ({}),
      }),
      destroy: () => {
        destroyed = true;
      },
    };
    const fakeGpu = {
      requestAdapter: () => adapterPromise,
      getPreferredCanvasFormat: () => "bgra8unorm",
    };

    let navReplaced = false;
    let origGpuDesc: PropertyDescriptor | undefined;
    try {
      Object.defineProperty(globalThis, "navigator", {
        value: { gpu: fakeGpu },
        configurable: true,
        writable: true,
      });
      navReplaced = true;
    } catch {
      const navObj = globalThis.navigator as unknown as Record<string, unknown>;
      origGpuDesc = Object.getOwnPropertyDescriptor(navObj, "gpu");
      Object.defineProperty(navObj, "gpu", { value: fakeGpu, configurable: true, writable: true });
    }

    try {
      await import("../../web/src/lib/remote/remote-decode.worker");
      const targetSelf = selfReplaced ? workerSelf : gObj;
      const handler = targetSelf.onmessage as ((ev: { data: Record<string, unknown> }) => void) | null;
      expect(typeof handler).toBe("function");

      const fakeCanvas = {
        width: 1280,
        height: 720,
        getContext: (kind: string) =>
          kind === "webgpu"
            ? {
                configure() {},
                unconfigure() {},
                getCurrentTexture: () => ({ createView: () => ({}) }),
              }
            : null,
      };

      handler!({ data: { type: "init", canvas: fakeCanvas } });
      handler!({ data: { type: "close" } });

      deferred.resolve?.({ requestDevice: async () => fakeDevice });
      for (let i = 0; i < 20 && !destroyed; i++) {
        await Promise.resolve();
      }

      expect(destroyed).toBe(true);
      expect(posted.some((m) => m.type === "ready")).toBe(false);
    } finally {
      if (selfReplaced) {
        if (origSelfDesc) Object.defineProperty(globalThis, "self", origSelfDesc);
        else delete gObj.self;
      } else {
        if (origPostMessage === undefined) delete gObj.postMessage;
        else gObj.postMessage = origPostMessage;
        if (origOnMessage === undefined) delete gObj.onmessage;
        else gObj.onmessage = origOnMessage;
      }
      if (navReplaced) {
        if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc);
        else delete gObj.navigator;
      } else {
        const navObj = globalThis.navigator as unknown as Record<string, unknown>;
        if (origGpuDesc) Object.defineProperty(navObj, "gpu", origGpuDesc);
        else delete navObj.gpu;
      }
    }
  });

  it("activates WSS-WebCodecs immediately on authenticated transport without creating an RTCPeerConnection", () => {
    installFakeWebSocket();
    const gObj = globalThis as unknown as Record<string, unknown>;
    const hadRtc = "RTCPeerConnection" in gObj;
    const origRtc = gObj.RTCPeerConnection;
    let rtcCreated = 0;
    gObj.RTCPeerConnection = class FakeRtcPeerConnection {
      constructor() {
        rtcCreated++;
      }
    };

    const { events, handlers } = createRecordingHandlers();
    const transport = new RemoteSignalTransport(handlers);
    transport.open("tkt_wss_1", false);
    const sigWs = FakeWebSocket.instances[0]!;
    sigWs.emitOpen();
    sigWs.emitJson({ type: "authenticated", transport: "wss-webcodecs" });
    sigWs.emitJson({ type: "transport_changed", transport: "wss-webcodecs" });
    expect(events.authTransports).toEqual(["wss-webcodecs"]);
    expect(events.transportChanges).toEqual(["wss-webcodecs"]);

    const states: Array<{ state: RemoteClientConnectionState; reason?: string }> = [];
    const wssChanges: boolean[] = [];
    const client = new RemoteWebRtcClient({
      sessionId: "rsess_wss_1",
      ticket: "tkt_wss_2",
      provider: "apollo-webrtc",
      iceServers: [],
      audioMuted: true,
      callbacks: {
        onStateChange: (state, reason) => states.push({ state, reason }),
        onWssFallbackChange: (active) => wssChanges.push(active),
        onDisplayInfo: () => undefined,
        onTelemetry: () => undefined,
      },
    });

    try {
      client.connect();
      const ws = FakeWebSocket.instances[1]!;
      ws.emitOpen();
      ws.emitJson({ type: "authenticated", transport: "wss-webcodecs" });
      expect(rtcCreated).toBe(0);
      expect(wssChanges).toContain(true);
      expect(states.at(-1)?.state).toBe("connected");
      const sentTypes = ws.sent
        .filter((s): s is string => typeof s === "string")
        .map((s) => (JSON.parse(s) as { type?: string }).type);
      expect(sentTypes).toContain("wss_fallback_activate");
      expect(sentTypes).toContain("request_pli");
    } finally {
      client.close();
      if (hadRtc) gObj.RTCPeerConnection = origRtc;
      else delete gObj.RTCPeerConnection;
    }
  });
});
