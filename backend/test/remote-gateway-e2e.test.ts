import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHardwareAgentApp } from "../src/agent";
import { createApp } from "../src/app";
import { createAuthManager } from "../src/auth";
import { createConfigStore } from "../src/config";
import {
  buildFfmpegCaptureArgs,
  createRemoteGatewayApp,
  GatewaySessionBridge,
  type GatewaySocketLike,
} from "../src/gateway";
import { probeSingleHostStatus, type StatusProbeContext } from "../src/hosts/status-probe";
import { SystemLogger } from "../src/logger";
import { createRemoteController } from "../src/remote";
import { REMOTE_FRAME } from "../src/remote/types";
import { makeDisplay, makeMockAudio, makeMockKvm, tempCfg } from "./helpers";

function waitWithin<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function waitUntil(predicate: () => boolean, ms: number, label: string): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const check = setInterval(() => {
      if (predicate()) {
        clearInterval(check);
        clearTimeout(timer);
        resolve();
      }
    }, 20);
    const timer = setTimeout(() => {
      clearInterval(check);
      reject(new Error(`Timed out after ${ms}ms waiting for ${label}`));
    }, ms);
  });
}

function cookieJarFromSetCookies(setCookies: string[]): string {
  return setCookies
    .filter((c) => !c.includes("Max-Age=0"))
    .map((c) => c.split(";")[0]!)
    .join("; ");
}

function buildSyntheticH264Stream(): Uint8Array {
  // Valid Annex-B Baseline SPS (1280x720) + PPS + IDR + P-frame
  // SPS for 1280x720 Baseline L3.1:
  // profile_idc=0x42, compat=0xe0, level=0x1f, sps_id=0, log2_max_frame_num_minus4=0,
  // poc_type=0, log2_max_poc_lsb_minus4=0, max_num_ref=1, gaps=0, mb_w-1=79 (80*16=1280),
  // mb_h-1=44 (45*16=720), frame_mbs_only=1, direct_8x8=1, cropping=0
  const sps = new Uint8Array([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f,
    0xda, 0x01, 0x40, 0x16, 0xe4, 0x00,
  ]);
  const pps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80]);
  const idr = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0xaa, 0xbb]);
  const pFrame = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22, 0x33]);
  const tailAud = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x09, 0xf0]);
  const nextSc = new Uint8Array([0x00, 0x00, 0x00, 0x01]);
  const parts = [sps, pps, idr, pFrame, tailAud, nextSc];
  const total = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let off = 0;
  for (const part of parts) {
    total.set(part, off);
    off += part.length;
  }
  return total;
}

describe("Remote Video Gateway Security, Readiness & Loopback E2E", () => {
  it("enforces loopback-only peer IP, X-Gateway-Token auth, SSRF agentUrl validation, and maxSessions cap", async () => {
    const gwToken = "gw-secret-token-0123456789abcdef";
    let peerIp = "127.0.0.1";
    const gw = createRemoteGatewayApp({
      token: gwToken,
      maxSessions: 1,
      allowLoopbackAgent: false,
      getPeerIp: () => peerIp,
    });

    try {
      // 1. Non-loopback caller rejected with 403
      peerIp = "192.168.1.50";
      const nonLoop = await gw.app.handle(
        new Request("http://127.0.0.1:3860/health", {
          headers: { "x-gateway-token": gwToken },
        })
      );
      expect(nonLoop.status).toBe(403);
      expect(((await nonLoop.json()) as { error?: string }).error).toBe("forbidden_non_loopback");

      // 2. Missing / wrong token rejected with 401
      peerIp = "127.0.0.1";
      const unauth = await gw.app.handle(new Request("http://127.0.0.1:3860/health"));
      expect(unauth.status).toBe(401);

      const badTok = await gw.app.handle(
        new Request("http://127.0.0.1:3860/health", {
          headers: { "x-gateway-token": "wrong-token" },
        })
      );
      expect(badTok.status).toBe(401);

      // 3. Valid auth succeeds on /health and /internal/rdp/health
      const okHealth = await gw.app.handle(
        new Request("http://127.0.0.1:3860/health", {
          headers: { "x-gateway-token": gwToken },
        })
      );
      expect(okHealth.status).toBe(200);
      expect(((await okHealth.json()) as { transport?: string }).transport).toBe("wss-webcodecs");

      // 4. SSRF-blocked agentUrl targets rejected with 400
      for (const badUrl of [
        "http://8.8.8.8:3850",
        "http://169.254.169.254:80",
        "http://127.0.0.1:3850",
        "http://127.example.com:3850",
        "http://192.168.1.20:3190",
        "http://192.168.1.20:9222",
      ]) {
        const ssrfRes = await gw.app.handle(
          new Request("http://127.0.0.1:3860/internal/sessions", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-gateway-token": gwToken,
            },
            body: JSON.stringify({
              remoteSessionId: "sess_ssrf_1",
              targetHost: "192.168.1.20",
              agentUrl: badUrl,
            }),
          })
        );
        expect(ssrfRes.status).toBe(400);
        expect(((await ssrfRes.json()) as { error?: string }).error).toBe(
          "invalid_agent_url_ssrf_blocked"
        );
      }

      // 5. Create 1 valid LAN session, then enforce maxSessions = 1 (429)
      const createOk = await gw.app.handle(
        new Request("http://127.0.0.1:3860/internal/sessions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-gateway-token": gwToken,
          },
          body: JSON.stringify({
            remoteSessionId: "sess_cap_1",
            targetHost: "192.168.1.20",
            agentUrl: "http://192.168.1.20:3850",
          }),
        })
      );
      expect(createOk.status).toBe(200);

      const createCap = await gw.app.handle(
        new Request("http://127.0.0.1:3860/internal/sessions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-gateway-token": gwToken,
          },
          body: JSON.stringify({
            remoteSessionId: "sess_cap_2",
            targetHost: "192.168.1.21",
            agentUrl: "http://192.168.1.21:3850",
          }),
        })
      );
      expect(createCap.status).toBe(429);
      expect(((await createCap.json()) as { error?: string }).error).toBe(
        "max_gateway_sessions_reached"
      );
    } finally {
      gw.close();
    }
  });

  it("recognizes gatewayConfigured for PANEDECK_RDP_SIDECAR_URL and marks host remoteReady when gateway healthy + agent videoEnabled", async () => {
    const prevGw = process.env.PANEDECK_REMOTE_GATEWAY_URL;
    const prevRdp = process.env.PANEDECK_RDP_SIDECAR_URL;
    delete process.env.PANEDECK_REMOTE_GATEWAY_URL;
    process.env.PANEDECK_RDP_SIDECAR_URL = "http://127.0.0.1:3861";

    const cfgPath = tempCfg();
    try {
      const ctrl = createRemoteController({ enableSweepTimer: false });
      expect(ctrl.gatewayConfigured).toBe(true);
      ctrl.close();

      const store = createConfigStore(cfgPath);
      store.patch({
        modules: {
          pbp: true,
          kvm: true,
          kvmProvider: "deskflow",
          audio: true,
          audioProvider: "sonobus-aoo",
          peerRelay: true,
          wol: true,
          remote: true,
          remoteProvider: "apollo-webrtc",
        },
        hosts: [
          {
            id: "peer",
            label: "Windows PC",
            os: "windows",
            role: "peer",
            inputVcp: 17,
            peerUrl: "http://192.168.50.20:3850",
            ip: "192.168.50.20",
          },
        ],
      });
      const cfg = store.read();
      const host = cfg.hosts[0]!;

      const makeProbeCtx = (gwHealthy: boolean): StatusProbeContext => {
        let gwCache: { ok: boolean; at: number } | null = null;
        return {
          now: () => 1_700_000_000_000,
          runtimeMode: "hub",
          getGatewayHealthUrl: () => (gwHealthy ? "http://127.0.0.1:3860" : null),
          getGatewayToken: () => "gw-tok",
          get gatewayHealthCache() {
            return gwCache;
          },
          setGatewayHealthCache(next) {
            gwCache = next;
          },
          probeTcp: async () => "refused",
          fetchImpl: (async (input: string | URL) => {
            const url = String(input);
            if (url.endsWith("/health") && url.includes("127.0.0.1:3860")) {
              return new Response(JSON.stringify({ ok: gwHealthy, ready: gwHealthy }), { status: 200 });
            }
            if (url.endsWith("/remote/health")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  capabilities: ["vcp", "remote-health", "input", "video"],
                  inputEnabled: true,
                  videoEnabled: true,
                  openRemotePorts: [],
                  remoteReady: true,
                }),
                { status: 200 }
              );
            }
            return new Response("not found", { status: 404 });
          }) as unknown as typeof fetch,
        };
      };

      const stReady = await probeSingleHostStatus({
        pctx: makeProbeCtx(true),
        cfg,
        host,
        bypassCache: true,
        recentSleepUntilMs: 0,
      });
      expect(stReady.remoteReady).toBe(true);
      expect(stReady.touchpadReady).toBe(true);

      const stNoGw = await probeSingleHostStatus({
        pctx: makeProbeCtx(false),
        cfg,
        host,
        bypassCache: true,
        recentSleepUntilMs: 0,
      });
      expect(stNoGw.remoteReady).toBe(false);
    } finally {
      if (prevGw !== undefined) process.env.PANEDECK_REMOTE_GATEWAY_URL = prevGw;
      else delete process.env.PANEDECK_REMOTE_GATEWAY_URL;
      if (prevRdp !== undefined) process.env.PANEDECK_RDP_SIDECAR_URL = prevRdp;
      else delete process.env.PANEDECK_RDP_SIDECAR_URL;
      rmSync(cfgPath, { force: true });
    }
  });

  it("streams video_config, display_info, 0x50 video chunks, HID input, and RELEASE_ALL teardown end-to-end across Hub <-> Gateway <-> Mock Agent", async () => {
    const cfgPath = tempCfg();
    const rootTmp = join(
      tmpdir(),
      `panedeck-gw-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const agentToken = "agent-e2e-token-0123456789abcdef";
    const gwToken = "gateway-e2e-token-0123456789abcdef";
    const h264Payload = buildSyntheticH264Stream();

    let videoAborted = false;
    const agentInputFrames: Uint8Array[] = [];
    const mockAgentServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        if (req.headers.get("x-relay-token") !== agentToken) {
          return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 });
        }
        const url = new URL(req.url);
        if (url.pathname === "/input/stream") {
          if (server.upgrade(req)) return undefined;
          return new Response("upgrade_failed", { status: 400 });
        }
        if (url.pathname === "/video/stream") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              req.signal.addEventListener("abort", () => {
                videoAborted = true;
                try {
                  controller.close();
                } catch {
                  // already closed
                }
              });
              controller.enqueue(h264Payload);
            },
            cancel() {
              videoAborted = true;
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              "Content-Type": "video/h264",
              "X-PaneDeck-Video-Width": "1280",
              "X-PaneDeck-Video-Height": "720",
            },
          });
        }
        return new Response("not_found", { status: 404 });
      },
      websocket: {
        open() {},
        message(_ws, msg) {
          if (msg instanceof Uint8Array) {
            agentInputFrames.push(new Uint8Array(msg));
          }
        },
      },
    });

    const lanAgentOrigin = "http://192.168.50.20:3850";
    const localAgentBase = `http://127.0.0.1:${mockAgentServer.port}`;
    const gw = createRemoteGatewayApp({
      token: gwToken,
      fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const mapped = rawUrl.startsWith(lanAgentOrigin)
          ? localAgentBase + rawUrl.slice(lanAgentOrigin.length)
          : rawUrl;
        return fetch(mapped, init);
      }) as typeof fetch,
      wsFactory: (url, headers) => {
        const mapped = url.replace("ws://192.168.50.20:3850", `ws://127.0.0.1:${mockAgentServer.port}`);
        const BunWs = WebSocket as unknown as new (
          u: string,
          opts?: { headers?: Record<string, string> }
        ) => GatewaySocketLike & { binaryType?: string };
        const ws = new BunWs(mapped, { headers });
        ws.binaryType = "arraybuffer";
        return ws;
      },
    });
    gw.app.listen({ hostname: "127.0.0.1", port: 0 });
    const gwPort = gw.app.server!.port;
    const gwUrl = `http://127.0.0.1:${gwPort}`;

    const store = createConfigStore(cfgPath);
    store.patch({
      securityTier: "lan",
      publicHost: "http://127.0.0.1",
      authAccess: { autoUnlockLocalhost: true, autoUnlockLan: false },
      modules: {
        pbp: true,
        kvm: true,
        kvmProvider: "deskflow",
        audio: true,
        audioProvider: "sonobus-aoo",
        peerRelay: true,
        wol: true,
        remote: true,
        remoteProvider: "apollo-webrtc",
      },
      peerRelay: {
        enabled: true,
        windowsUrl: lanAgentOrigin,
        token: agentToken,
      },
      hosts: [
        {
          id: "peer",
          label: "Workstation",
          os: "windows",
          role: "peer",
          inputVcp: 17,
          peerUrl: lanAgentOrigin,
          ip: "192.168.50.20",
        },
      ],
    });

    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://127.0.0.1",
      trustedProxies: ["127.0.0.1"],
    });
    const remoteController = createRemoteController({
      gatewayUrl: gwUrl,
      gatewayToken: gwToken,
      enableSweepTimer: false,
      onAudit: (e) => auth.audit.record(e),
    });
    const app = createApp({
      configPath: cfgPath,
      auth,
      remoteController,
      getPeerIp: () => "127.0.0.1",
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      logger: new SystemLogger({ filePath: "" }),
      ddc: { run: async () => ({ ok: true }) },
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
    });
    app.listen({ hostname: "127.0.0.1", port: 0 });
    const hubPort = app.server!.port;

    let browserWs: WebSocket | null = null;
    try {
      const issued = auth.issueSession({
        authMethod: "pair",
        clientIp: "127.0.0.1",
        userAgent: "PaneDeck Test Browser",
        secure: false,
        grantInitialStepUp: true,
      });
      const jar = cookieJarFromSetCookies(issued.setCookies);

      // 1. GET /api/remote/sessions reports gatewayConfigured: true
      const sessListRes = await fetch(`http://127.0.0.1:${hubPort}/api/remote/sessions`, {
        headers: { cookie: jar },
      });
      expect(sessListRes.status).toBe(200);
      const sessList = (await sessListRes.json()) as { gatewayConfigured?: boolean };
      expect(sessList.gatewayConfigured).toBe(true);

      // 2. POST /api/remote/sessions mints ticket
      const createRes = await fetch(`http://127.0.0.1:${hubPort}/api/remote/sessions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1",
          cookie: jar,
          "x-panedeck-csrf": issued.csrfToken,
        },
        body: JSON.stringify({ hostId: "peer" }),
      });
      expect(createRes.status).toBe(200);
      const created = (await createRes.json()) as {
        ok: boolean;
        sessionId: string;
        ticket: string;
      };
      expect(created.ok).toBe(true);

      // 3. Connect browser WS /api/remote/signal and verify video_config + display_info + 0x50 chunks
      const jsonMsgs: Array<Record<string, unknown>> = [];
      const binaryMsgs: Uint8Array[] = [];

      browserWs = new WebSocket(`ws://127.0.0.1:${hubPort}/api/remote/signal`, {
        headers: {
          origin: "http://127.0.0.1",
          cookie: jar,
        },
      } as unknown as string[]);
      browserWs.binaryType = "arraybuffer";
      browserWs.onmessage = (ev) => {
        if (typeof ev.data === "string") {
          try {
            jsonMsgs.push(JSON.parse(ev.data) as Record<string, unknown>);
          } catch {
            // ignore
          }
        } else if (ev.data instanceof ArrayBuffer) {
          binaryMsgs.push(new Uint8Array(ev.data));
        } else if (ev.data instanceof Uint8Array) {
          binaryMsgs.push(new Uint8Array(ev.data));
        }
      };

      await waitWithin(
        new Promise<void>((resolve, reject) => {
          browserWs!.onopen = () => {
            browserWs!.send(JSON.stringify({ type: "auth", ticket: created.ticket }));
            resolve();
          };
          browserWs!.onerror = () => reject(new Error("browser_ws_open_failed"));
        }),
        3_000,
        "browser ws open"
      );

      await waitUntil(
        () =>
          jsonMsgs.some((m) => m.type === "authenticated" && m.transport === "wss-webcodecs") &&
          jsonMsgs.some((m) => m.type === "video_config") &&
          jsonMsgs.some((m) => m.type === "display_info") &&
          binaryMsgs.length >= 2,
        4_000,
        "gateway video_config + chunks"
      );

      const authMsg = jsonMsgs.find((m) => m.type === "authenticated")!;
      expect(authMsg.transport).toBe("wss-webcodecs");

      const vidCfg = jsonMsgs.find((m) => m.type === "video_config")!;
      expect(String(vidCfg.codec)).toMatch(/^avc1\./);
      expect(typeof vidCfg.description).toBe("string");
      expect((vidCfg.description as string).length).toBeGreaterThan(8);

      const dispMsg = jsonMsgs.find((m) => m.type === "display_info")!;
      expect(dispMsg.width).toBe(1280);
      expect(dispMsg.height).toBe(720);

      expect(binaryMsgs[0]![0]).toBe(REMOTE_FRAME.WSS_VIDEO_CHUNK);
      expect(binaryMsgs[0]![5]).toBe(1); // IDR keyframe
      expect(binaryMsgs[1]![0]).toBe(REMOTE_FRAME.WSS_VIDEO_CHUNK);
      expect(binaryMsgs[1]![5]).toBe(0); // P-frame

      // 4. Send binary HID mouse button frame -> arrives at mock agent /input/stream
      const mouseClick = new Uint8Array([REMOTE_FRAME.MOUSE_BTN, 1, 1, 0, 0]);
      browserWs.send(mouseClick);

      await waitUntil(
        () => agentInputFrames.some((f) => f[0] === REMOTE_FRAME.MOUSE_BTN),
        3_000,
        "agent input forwarding"
      );

      // 5. Delete session -> agent receives RELEASE_ALL (0x14) and upstream /video/stream aborts
      const delRes = await fetch(`http://127.0.0.1:${hubPort}/api/remote/sessions/${created.sessionId}`, {
        method: "DELETE",
        headers: {
          origin: "http://127.0.0.1",
          cookie: jar,
          "x-panedeck-csrf": issued.csrfToken,
        },
      });
      expect(delRes.status).toBe(200);

      await waitUntil(
        () =>
          videoAborted &&
          agentInputFrames.some(
            (f) => f.byteLength === 1 && f[0] === REMOTE_FRAME.RELEASE_ALL
          ),
        3_000,
        "agent release_all and video abort"
      );
    } finally {
      try {
        browserWs?.close();
      } catch {
        // ignore
      }
      await remoteController.close();
      gw.close();
      await gw.app.stop();
      await app.stop();
      mockAgentServer.stop(true);
      rmSync(cfgPath, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it("gates GET /video/stream on allowVideo + ffmpeg availability and stops capture cleanly on request abort", async () => {
    const token = "agent-video-route-token-0123456789";
    const mockDdc = { async run() { return { ok: true }; } };
    const prevFfmpegEnv = process.env.PANEDECK_FFMPEG_BIN;

    // 1. Default allowVideo=false -> 403 video_disabled
    const lockedAgent = createHardwareAgentApp({
      token,
      ddc: mockDdc,
      allowVideo: false,
      getPeerIp: () => "192.168.8.10",
    });
    const resDisabled = await lockedAgent.app.handle(
      new Request("http://192.168.8.20:3850/video/stream", {
        headers: { "x-relay-token": token },
      })
    );
    expect(resDisabled.status).toBe(403);
    expect(((await resDisabled.json()) as { error?: string }).error).toBe("video_disabled");
    lockedAgent.close();

    // 2. allowVideo=true without ffmpeg -> 503 ffmpeg_unavailable
    process.env.PANEDECK_FFMPEG_BIN = "/nonexistent/panedeck-missing-ffmpeg";
    const missingBinAgent = createHardwareAgentApp({
      token,
      ddc: mockDdc,
      allowVideo: true,
      getPeerIp: () => "192.168.8.10",
    });
    const resMissing = await missingBinAgent.app.handle(
      new Request("http://192.168.8.20:3850/video/stream", {
        headers: { "x-relay-token": token },
      })
    );
    expect(resMissing.status).toBe(503);
    expect(((await resMissing.json()) as { error?: string }).error).toBe("ffmpeg_unavailable");
    missingBinAgent.close();
    if (prevFfmpegEnv !== undefined) process.env.PANEDECK_FFMPEG_BIN = prevFfmpegEnv;
    else delete process.env.PANEDECK_FFMPEG_BIN;

    // 3. allowVideo=true with capture factory -> 200 video/h264 + stop() on abort
    let stopped = false;
    const videoAgent = createHardwareAgentApp({
      token,
      ddc: mockDdc,
      allowVideo: true,
      videoCaptureFactory: () => ({
        encoder: "mock-h264",
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f]));
          },
        }),
        stop: () => {
          stopped = true;
        },
      }),
      getPeerIp: () => "192.168.8.10",
    });
    try {
      const rhRes = await videoAgent.app.handle(
        new Request("http://192.168.8.20:3850/remote/health", {
          headers: { "x-relay-token": token },
        })
      );
      expect(rhRes.status).toBe(200);
      const rh = (await rhRes.json()) as { videoEnabled?: boolean; capabilities?: string[]; remoteReady?: boolean };
      expect(rh.videoEnabled).toBe(true);
      expect(rh.remoteReady).toBe(true);
      expect(rh.capabilities).toContain("video");

      const abortCtrl = new AbortController();
      const streamRes = await videoAgent.app.handle(
        new Request("http://192.168.8.20:3850/video/stream?fps=30&bitrateKbps=4000&maxWidth=1280", {
          headers: { "x-relay-token": token },
          signal: abortCtrl.signal,
        })
      );
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("content-type")).toBe("video/h264");
      expect(streamRes.headers.get("x-panedeck-video-fps")).toBe("30");

      const reader = streamRes.body!.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(firstChunk.value?.byteLength).toBeGreaterThan(0);

      abortCtrl.abort();
      await reader.cancel().catch(() => undefined);
      expect(stopped).toBe(true);

      // 4. Pre-aborted request does not invoke videoCaptureFactory
      let spawnedAfterAbort = 0;
      const preAbortedAgent = createHardwareAgentApp({
        token,
        ddc: mockDdc,
        allowVideo: true,
        videoCaptureFactory: () => {
          spawnedAfterAbort++;
          return {
            encoder: "mock-h264",
            stream: new ReadableStream<Uint8Array>(),
            stop: () => undefined,
          };
        },
        getPeerIp: () => "192.168.8.10",
      });
      const preAbortCtrl = new AbortController();
      preAbortCtrl.abort();
      const resPreAbort = await preAbortedAgent.app.handle(
        new Request("http://192.168.8.20:3850/video/stream", {
          headers: { "x-relay-token": token },
          signal: preAbortCtrl.signal,
        })
      );
      expect(resPreAbort.status).toBe(499);
      expect(spawnedAfterAbort).toBe(0);
      preAbortedAgent.close();
    } finally {
      videoAgent.close();
    }
  });

  it("emits provider_unavailable when upstream video stream closes with 0 bytes and rejects 127.example.com even with allowLoopbackAgent", async () => {
    const gwToken = "gw-empty-tok-0123456789abcdef";
    const gw = createRemoteGatewayApp({
      token: gwToken,
      allowLoopbackAgent: true,
      getPeerIp: () => "127.0.0.1",
      fetchImpl: (async () => new Response(new Uint8Array(0), { status: 200 })) as unknown as typeof fetch,
    });
    gw.app.listen({ hostname: "127.0.0.1", port: 0 });
    const port = gw.app.server!.port;

    let ws: WebSocket | null = null;
    try {
      const badHost = await gw.app.handle(
        new Request("http://127.0.0.1:3860/internal/sessions", {
          method: "POST",
          headers: { "content-type": "application/json", "x-gateway-token": gwToken },
          body: JSON.stringify({
            remoteSessionId: "sess_spoof_1",
            targetHost: "127.0.0.1",
            agentUrl: "http://127.example.com:3850",
          }),
        })
      );
      expect(badHost.status).toBe(400);

      const createRes = await fetch(`http://127.0.0.1:${port}/internal/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-gateway-token": gwToken },
        body: JSON.stringify({
          remoteSessionId: "sess_empty_1",
          targetHost: "192.168.50.20",
          agentUrl: "http://192.168.50.20:3850",
        }),
      });
      expect(createRes.status).toBe(200);

      const msgs: Array<Record<string, unknown>> = [];
      ws = new WebSocket(`ws://127.0.0.1:${port}/internal/sessions/sess_empty_1/signal`, {
        headers: { "x-gateway-token": gwToken },
      } as unknown as string[]);
      ws.onmessage = (ev) => {
        if (typeof ev.data === "string") {
          msgs.push(JSON.parse(ev.data) as Record<string, unknown>);
        }
      };

      await waitUntil(
        () => msgs.some((m) => m.type === "error" && m.error === "provider_unavailable"),
        3_000,
        "empty video stream provider_unavailable"
      );

      // Verify quality_hint clamps omitted fields against spec.maxFps and spec.maxBitrateKbps
      const seenStreamQueries: string[] = [];
      const capGw = createRemoteGatewayApp({
        token: gwToken,
        allowLoopbackAgent: false,
        getPeerIp: () => "127.0.0.1",
        fetchImpl: (async (input: RequestInfo | URL) => {
          seenStreamQueries.push(String(input));
          return new Response(new ReadableStream<Uint8Array>(), { status: 200 });
        }) as unknown as typeof fetch,
      });
      capGw.app.listen({ hostname: "127.0.0.1", port: 0 });
      const capPort = capGw.app.server!.port;
      let capWs: WebSocket | null = null;
      try {
        const capCreate = await fetch(`http://127.0.0.1:${capPort}/internal/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-gateway-token": gwToken },
          body: JSON.stringify({
            remoteSessionId: "sess_cap_clamp_1",
            targetHost: "192.168.50.20",
            agentUrl: "http://192.168.50.20:3850",
            maxFps: 30,
            maxBitrateKbps: 4000,
          }),
        });
        expect(capCreate.status).toBe(200);
        capWs = new WebSocket(`ws://127.0.0.1:${capPort}/internal/sessions/sess_cap_clamp_1/signal`, {
          headers: { "x-gateway-token": gwToken },
        } as unknown as string[]);
        await waitUntil(
          () => capWs!.readyState === WebSocket.OPEN && seenStreamQueries.length >= 1,
          3_000,
          "initial capped video query"
        );
        expect(seenStreamQueries[0]).toContain("fps=30");
        expect(seenStreamQueries[0]).toContain("bitrateKbps=4000");

        capWs.send(JSON.stringify({ type: "quality_hint", profile: "lan-120fps" }));
        await waitUntil(() => seenStreamQueries.length >= 2, 3_000, "quality_hint capped video query");
        expect(seenStreamQueries[1]).toContain("fps=30");
        expect(seenStreamQueries[1]).toContain("bitrateKbps=4000");
      } finally {
        try {
          capWs?.close();
        } catch {
          // ignore
        }
        capGw.close();
        await capGw.app.stop();
      }
    } finally {
      try {
        ws?.close();
      } catch {
        // ignore
      }
      gw.close();
      await gw.app.stop();
    }
  });

  it("stops video on detachSocket, queues combo frames until inputWs opens, rejects malformed combo hids, honors Linux DISPLAY + AUD bsf, and avoids duplicate pong on ping", async () => {
    // 1. Linux buildFfmpegCaptureArgs honors DISPLAY env and emits AUD bitstream filter
    const prevDisplay = process.env.DISPLAY;
    process.env.DISPLAY = ":9";
    try {
      const linuxArgs = buildFfmpegCaptureArgs({ platform: "linux", fps: 30, maxWidth: 1920, bitrateKbps: 6000 }, "libx264");
      expect(linuxArgs).toContain(":9");
      expect(linuxArgs).toContain("-bsf:v");
      expect(linuxArgs).toContain("h264_metadata=aud=insert");
    } finally {
      if (prevDisplay !== undefined) process.env.DISPLAY = prevDisplay;
      else delete process.env.DISPLAY;
    }

    // 2. GatewaySessionBridge: detachSocket stops active video, combo queues during connecting & rejects invalid hids
    let captureStartCount = 0;
    let captureStopCount = 0;
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const sentInputFrames: Array<string | Uint8Array> = [];
    const mockInputWs: GatewaySocketLike = {
      readyState: 0, // connecting initially
      send: (d) => sentInputFrames.push(d),
      close: () => {
        mockInputWs.readyState = 3;
      },
      addEventListener: (type, fn) => {
        const arr = listeners.get(type) ?? [];
        arr.push(fn);
        listeners.set(type, arr);
      },
    };
    const bridge = new GatewaySessionBridge(
      {
        remoteSessionId: "sess_detach_combo",
        provider: "apollo-webrtc",
        targetHost: "192.168.50.20",
        agentUrl: "http://192.168.50.20:3850",
      },
      {
        fetchImpl: (async () => {
          captureStartCount++;
          return new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                captureStopCount++;
              },
            }),
            { status: 200 }
          );
        }) as unknown as typeof fetch,
        wsFactory: () => mockInputWs,
      }
    );

    const sockSentJson: Array<Record<string, unknown>> = [];
    const sock1 = {
      sendJson: (m: Record<string, unknown>) => sockSentJson.push(m),
      sendBinary: () => {},
      close: () => {},
    };
    bridge.attachSocket(sock1);
    await waitUntil(() => captureStartCount === 1, 2_000, "initial capture start");

    // Malformed combo emits error and does not queue
    bridge.handleSignalMessage({ type: "combo", hids: [999] });
    expect(sockSentJson.some((m) => m.type === "error" && m.error === "invalid_combo_hids")).toBe(true);

    // Valid combo while inputWs.readyState === 0 queues and flushes once open
    bridge.handleSignalMessage({ type: "combo", hids: [224, 4] });
    expect(sentInputFrames.length).toBe(0);
    mockInputWs.readyState = 1;
    for (const fn of listeners.get("open") ?? []) fn({});
    expect(sentInputFrames).toContain(JSON.stringify({ type: "combo", hids: [224, 4] }));

    // detachSocket immediately stops upstream video capture, re-attaching restarts it
    bridge.detachSocket(sock1);
    await waitUntil(() => captureStopCount >= 1, 2_000, "detachSocket video stop");
    bridge.attachSocket(sock1);
    await waitUntil(() => captureStartCount === 2, 2_000, "re-attach capture start");
    bridge.close();

    // 3. Hub <-> Gateway signal ping emits exactly one pong (no duplicate pong)
    const cfgPath = tempCfg();
    const rootTmp = join(tmpdir(), `panedeck-ping-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const gwToken = "gw-ping-token-0123456789abcdef";
    const gw = createRemoteGatewayApp({
      token: gwToken,
      allowLoopbackAgent: true,
      getPeerIp: () => "127.0.0.1",
      fetchImpl: (async () => new Response(new ReadableStream<Uint8Array>(), { status: 200 })) as unknown as typeof fetch,
    });
    gw.app.listen({ hostname: "127.0.0.1", port: 0 });
    const gwUrl = `http://127.0.0.1:${gw.app.server!.port}`;

    const store = createConfigStore(cfgPath);
    store.patch({
      securityTier: "lan",
      publicHost: "http://127.0.0.1",
      authAccess: { autoUnlockLocalhost: true, autoUnlockLan: false },
      hosts: [
        { id: "peer", label: "Workstation", os: "windows", role: "peer", inputVcp: 17, ip: "192.168.50.20" },
      ],
    });
    const auth = createAuthManager({
      enabled: true,
      configDir: join(rootTmp, "config"),
      stateDir: join(rootTmp, "state"),
      publicOrigin: "http://127.0.0.1",
      trustedProxies: ["127.0.0.1"],
    });
    const remoteController = createRemoteController({
      gatewayUrl: gwUrl,
      gatewayToken: gwToken,
      enableSweepTimer: false,
    });
    const app = createApp({
      configPath: cfgPath,
      auth,
      remoteController,
      getPeerIp: () => "127.0.0.1",
      kvm: makeMockKvm().controller,
      audio: makeMockAudio().controller,
      logger: new SystemLogger({ filePath: "" }),
      ddc: { run: async () => ({ ok: true }) },
      displayInspector: async () => makeDisplay(),
      usbInspector: async () => ({
        hubAttachedToMac: true,
        webcamDetected: false,
        monitorLanDetected: false,
        peripherals: [],
      }),
    });
    app.listen({ hostname: "127.0.0.1", port: 0 });
    const hubPort = app.server!.port;
    let ws: WebSocket | null = null;
    try {
      const issued = auth.issueSession({
        authMethod: "pair",
        clientIp: "127.0.0.1",
        userAgent: "Test",
        secure: false,
        grantInitialStepUp: true,
      });
      const jar = cookieJarFromSetCookies(issued.setCookies);
      const createRes = await fetch(`http://127.0.0.1:${hubPort}/api/remote/sessions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1",
          cookie: jar,
          "x-panedeck-csrf": issued.csrfToken,
        },
        body: JSON.stringify({ hostId: "peer" }),
      });
      const created = (await createRes.json()) as { ticket: string };
      const msgs: Array<Record<string, unknown>> = [];
      ws = new WebSocket(`ws://127.0.0.1:${hubPort}/api/remote/signal`, {
        headers: { origin: "http://127.0.0.1", cookie: jar },
      } as unknown as string[]);
      ws.onmessage = (ev) => {
        if (typeof ev.data === "string") msgs.push(JSON.parse(ev.data) as Record<string, unknown>);
      };
      await waitWithin(
        new Promise<void>((resolve, reject) => {
          ws!.onopen = () => {
            ws!.send(JSON.stringify({ type: "auth", ticket: created.ticket }));
            resolve();
          };
          ws!.onerror = () => reject(new Error("ws_open_failed"));
        }),
        3_000,
        "ping test ws open"
      );
      await waitUntil(() => msgs.some((m) => m.type === "authenticated"), 3_000, "authenticated");
      ws.send(JSON.stringify({ type: "ping", ts: 4242 }));
      await waitUntil(() => msgs.some((m) => m.type === "pong" && m.ts === 4242), 2_000, "single pong");
      ws.send(JSON.stringify({ type: "activity_keepalive" }));
      await waitUntil(() => msgs.some((m) => m.type === "activity_ack"), 2_000, "activity_ack after ping");
      expect(msgs.filter((m) => m.type === "pong" && m.ts === 4242).length).toBe(1);
    } finally {
      try {
        ws?.close();
      } catch {
        // ignore
      }
      await remoteController.close();
      gw.close();
      await gw.app.stop();
      await app.stop();
      rmSync(cfgPath, { force: true });
      rmSync(rootTmp, { recursive: true, force: true });
    }
  });
});
