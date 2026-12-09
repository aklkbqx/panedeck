import { describe, expect, it } from "bun:test";
import { createInitialDemoConfig } from "../../web/src/lib/demo-fixtures";
import { createDemoHostsMock } from "../../web/src/lib/demo-hosts-mock";
import { demoFetch } from "../../web/src/lib/demo-transport";

describe("Browser-Only DemoTransport", () => {
  it("exposes unlocked auth status and simulated displays", async () => {
    const authRes = await demoFetch("/api/auth/status");
    expect(authRes.status).toBe(200);
    const authJson = (await authRes.json()) as { authenticated: boolean; authRequired: boolean };
    expect(authJson.authenticated).toBe(true);
    expect(authJson.authRequired).toBe(false);

    const stateRes = await demoFetch("/api/state");
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as {
      displays: Array<{ name: string }>;
      activeMode: string;
    };
    expect(stateJson.displays.length).toBe(3);
    expect(stateJson.displays[0]?.name).toBe("PHL 499P9");
  });

  it("enforces factory-reset VCP blocklist and mutates split mode & brightness", async () => {
    const blocked = await demoFetch("/api/vcp", {
      method: "POST",
      body: JSON.stringify({ code: "0x04", value: 1 }),
    });
    expect(blocked.status).toBe(400);
    const blockedJson = (await blocked.json()) as { error: string };
    expect(blockedJson.error).toBe("blocked_reset_vcp");

    const okBri = await demoFetch("/api/vcp", {
      method: "POST",
      body: JSON.stringify({ code: "0x10", value: 82 }),
    });
    expect(okBri.status).toBe(200);

    const split = await demoFetch("/api/mode/split", { method: "POST" });
    expect(split.status).toBe(200);
    const splitJson = (await split.json()) as { pbpDetected: boolean; mode: string };
    expect(splitJson.mode).toBe("split");
    expect(splitJson.pbpDetected).toBe(true);

    const swap = await demoFetch("/api/kvm/swap-layout", { method: "POST" });
    expect(swap.status).toBe(200);
    const swapJson = (await swap.json()) as { layout: string };
    expect(["mac-left", "mac-right"]).toContain(swapJson.layout);

    const diff = await demoFetch("/api/inspector/diff", {
      method: "POST",
      body: JSON.stringify({
        displayName: "Demo Display",
        before: { "0x10": { current: 50 } },
        after: { "0x10": { current: 80 } },
      }),
    });
    expect(diff.status).toBe(200);
    const diffJson = (await diff.json()) as { yaml: string };
    expect(diffJson.yaml).toContain("license: CC0-1.0");

    const resetPic = await demoFetch("/api/display/reset-picture", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(resetPic.status).toBe(200);
    const resetPicJson = (await resetPic.json()) as {
      ok: boolean;
      transport: string;
      values: { brightness: number; contrast: number };
    };
    expect(resetPicJson.ok).toBe(true);
    expect(resetPicJson.transport).toBe("ddc");
    expect(resetPicJson.values.brightness).toBe(70);
    expect(resetPicJson.values.contrast).toBe(50);

    const resetCfg = await demoFetch("/api/config/reset", {
      method: "POST",
      body: JSON.stringify({ scope: "display" }),
    });
    expect(resetCfg.status).toBe(200);
    const resetCfgJson = (await resetCfg.json()) as {
      ok: boolean;
      config: { split: { layout: string }; modes: { mac: { usbBounceInputVcp: number | null } } };
    };
    expect(resetCfgJson.ok).toBe(true);
    expect(resetCfgJson.config.split.layout).toBe("mac-left");
    expect(resetCfgJson.config.modes.mac.usbBounceInputVcp).toBe(16);
  });

  it("handles POST /api/usb/learn validation, usbHubBinding parity, and primary host sync", async () => {
    const invalid = await demoFetch("/api/usb/learn", {
      method: "POST",
      body: JSON.stringify({ vidPid: "not-a-vid-pid" }),
    });
    expect(invalid.status).toBe(400);
    const invalidJson = (await invalid.json()) as { ok: boolean; error: string };
    expect(invalidJson.ok).toBe(false);
    expect(invalidJson.error).toBe("invalid_vid_pid");

    const bound = await demoFetch("/api/usb/learn", {
      method: "POST",
      body: JSON.stringify({ vidPid: "0451:8142", label: "Monitor USB Hub" }),
    });
    expect(bound.status).toBe(200);
    const boundJson = (await bound.json()) as {
      ok: boolean;
      usbHubBinding: { vidPid: string; label?: string };
      usbHub: { hubAttachedToMac: boolean; matchedVidPid: string };
      config: { hosts: Array<{ id: string; role?: string; usbHubVidPid?: string }> };
    };
    expect(boundJson.ok).toBe(true);
    expect(boundJson.usbHubBinding).toEqual({ vidPid: "0451:8142", label: "Monitor USB Hub" });
    expect(typeof boundJson.usbHub.hubAttachedToMac).toBe("boolean");
    expect(boundJson.usbHub.matchedVidPid).toBe("0451:8142");
    const primaryAfterBind = boundJson.config.hosts.find((h) => h.id === "primary" || h.role === "primary");
    expect(primaryAfterBind?.usbHubVidPid).toBe("0451:8142");

    const cleared = await demoFetch("/api/usb/learn", {
      method: "POST",
      body: JSON.stringify({ clear: true }),
    });
    expect(cleared.status).toBe(200);
    const clearedJson = (await cleared.json()) as {
      ok: boolean;
      usbHubBinding: { vidPid: string; label?: string };
      usbHub: { hubAttachedToMac: boolean; matchedVidPid: string };
      config: { hosts: Array<{ id: string; role?: string; usbHubVidPid?: string }> };
    };
    expect(clearedJson.ok).toBe(true);
    expect(clearedJson.usbHubBinding).toEqual({ vidPid: "" });
    expect(clearedJson.usbHub.matchedVidPid).toBe("");
    const primaryAfterClear = clearedJson.config.hosts.find((h) => h.id === "primary" || h.role === "primary");
    expect(primaryAfterClear?.usbHubVidPid).toBeUndefined();
  });

  it("awaits wake completion when wait=true and avoids 409 host_offline on Wake & Remote", async () => {
    const config = createInitialDemoConfig("Studio Monitors");
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const mock = createDemoHostsMock(
      {
        getConfig: () => config,
        emitEvent: (type, payload) => events.push({ type, payload }),
        appendLog: () => undefined,
        jsonResponse: (payload, status = 200) =>
          new Response(JSON.stringify(payload), {
            status,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          }),
      },
      { wakeStepDelaysMs: [5, 10, 15] }
    );

    // 1. Default wait=true blocks until remote_ready/online, allowing session creation immediately.
    const wakeRes = await mock.handleHostRequest("POST", "/api/hosts/peer/wake", {
      wait: true,
      awaitRemote: true,
    });
    expect(wakeRes).not.toBeNull();
    expect(wakeRes!.status).toBe(200);
    const wakeJson = (await wakeRes!.json()) as {
      ok: boolean;
      status: { powerState: string; wakeStage: string; remoteReady: boolean };
    };
    expect(wakeJson.ok).toBe(true);
    expect(wakeJson.status.powerState).toBe("online");
    expect(wakeJson.status.wakeStage).toBe("remote_ready");
    expect(wakeJson.status.remoteReady).toBe(true);

    const sessionRes = await mock.handleRemoteRequest("POST", "/api/remote/sessions", {
      hostId: "peer",
      provider: "apollo-webrtc",
    });
    expect(sessionRes).not.toBeNull();
    expect(sessionRes!.status).toBe(200);
    const sessionJson = (await sessionRes!.json()) as { ok: boolean; sessionId?: string };
    expect(sessionJson.ok).toBe(true);
    expect(typeof sessionJson.sessionId).toBe("string");

    // 2. Sleep host again, then verify wait=false returns 202 immediately while waking.
    await mock.handleHostRequest("POST", "/api/hosts/peer/power", { action: "sleep" });
    const asyncWakeRes = await mock.handleHostRequest("POST", "/api/hosts/peer/wake", {
      wait: false,
    });
    expect(asyncWakeRes!.status).toBe(202);
    const asyncWakeJson = (await asyncWakeRes!.json()) as {
      ok: boolean;
      status: { powerState: string };
    };
    expect(asyncWakeJson.ok).toBe(true);
    expect(asyncWakeJson.status.powerState).toBe("waking");

    // 3. Cancel in-flight wake via DELETE /wake and confirm a waiting caller resolves with cancelled.
    await mock.handleHostRequest("POST", "/api/hosts/peer/power", { action: "sleep" });
    const pendingWakePromise = Promise.resolve(
      mock.handleHostRequest("POST", "/api/hosts/peer/wake", { wait: true })
    );
    const cancelRes = await mock.handleHostRequest("DELETE", "/api/hosts/peer/wake", {});
    expect(cancelRes!.status).toBe(200);
    const pendingWakeRes = await pendingWakePromise;
    const pendingWakeJson = (await pendingWakeRes!.json()) as { ok: boolean; error?: string };
    expect(pendingWakeJson.ok).toBe(false);
    expect(pendingWakeJson.error).toBe("cancelled");
  });

  it("supports end-to-end demoFetch Wake & Remote sequence without 409 host_offline", async () => {
    await demoFetch("/api/hosts/peer/power", {
      method: "POST",
      body: JSON.stringify({ action: "sleep" }),
    });
    const wakeRes = await demoFetch("/api/hosts/peer/wake", {
      method: "POST",
      body: JSON.stringify({ wait: true, awaitRemote: true }),
    });
    expect(wakeRes.status).toBe(200);
    const wakeJson = (await wakeRes.json()) as { ok: boolean; status: { powerState: string } };
    expect(wakeJson.ok).toBe(true);
    expect(wakeJson.status.powerState).toBe("online");

    const sessionRes = await demoFetch("/api/remote/sessions", {
      method: "POST",
      body: JSON.stringify({ hostId: "peer", provider: "apollo-webrtc" }),
    });
    expect(sessionRes.status).toBe(200);
    const sessionJson = (await sessionRes.json()) as { ok: boolean; sessionId?: string };
    expect(sessionJson.ok).toBe(true);
    expect(sessionJson.sessionId).toBeTruthy();

    // Restore peer sleeping default for any subsequent checks.
    await demoFetch("/api/hosts/peer/power", {
      method: "POST",
      body: JSON.stringify({ action: "sleep" }),
    });
  });

  it("updates demo cursor activeScreen and lockedScreen cleanly via POST /api/kvm/cursor-lock", async () => {
    const moveMac = await demoFetch("/api/kvm/cursor-lock", {
      method: "POST",
      body: JSON.stringify({ mode: "on", target: "mac" }),
    });
    expect(moveMac.status).toBe(200);
    const macJson = (await moveMac.json()) as {
      ok: boolean;
      gameLock: { locked: boolean; activeScreen: string; lockedScreen: string | null; manualOverride: string | null };
    };
    expect(macJson.ok).toBe(true);
    expect(macJson.gameLock.locked).toBe(true);
    expect(macJson.gameLock.lockedScreen).toBe(macJson.gameLock.activeScreen);

    const moveWin = await demoFetch("/api/kvm/cursor-lock", {
      method: "POST",
      body: JSON.stringify({ mode: "keep", target: "windows" }),
    });
    expect(moveWin.status).toBe(200);
    const winJson = (await moveWin.json()) as {
      gameLock: { locked: boolean; activeScreen: string; lockedScreen: string | null };
    };
    expect(winJson.gameLock.locked).toBe(true);
    expect(winJson.gameLock.lockedScreen).toBe(winJson.gameLock.activeScreen);
    expect(winJson.gameLock.activeScreen).not.toBe(macJson.gameLock.activeScreen);

    const backAuto = await demoFetch("/api/kvm/cursor-lock", {
      method: "POST",
      body: JSON.stringify({ mode: "auto", target: "current" }),
    });
    expect(backAuto.status).toBe(200);
    const autoJson = (await backAuto.json()) as {
      gameLock: { locked: boolean; lockedScreen: string | null; manualOverride: string | null };
    };
    expect(autoJson.gameLock.locked).toBe(false);
    expect(autoJson.gameLock.lockedScreen).toBeNull();
    expect(autoJson.gameLock.manualOverride).toBeNull();
  });
});
