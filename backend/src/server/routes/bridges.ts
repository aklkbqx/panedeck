import { Elysia } from "elysia";
import type { AudioController } from "../../audio";
import {
  DANGEROUS_VCP_CODES,
  parseIntStrict,
  redactConfig,
  toHexByte,
  type SplitLayout,
} from "../../config";
import type { AppContext } from "../context";

export function createBridgeRoutes(ctx: AppContext) {
  const {
    ddc,
    kvm,
    audio,
    store,
    logger,
    checkUsb,
    checkDisplay,
    waitMs,
    emitEvent,
    emitProgress,
    invalidateDdcCache,
    readBestVcp,
    writeBestVcp,
  } = ctx;

  return new Elysia({ prefix: "/api" })
    .get("/kvm/status", async () => {
      const config = store.read();
      const st =
        config.modules.kvmProvider !== "deskflow"
          ? await kvm.getStatus(config.split, config.modules.kvmProvider)
          : await kvm.getStatus(config.split);
      return {
        ok: true as const,
        kvm: { ...st, provider: st.provider ?? config.modules.kvmProvider },
      };
    })
    .post("/kvm/start", async ({ set }) => {
      const startedAt = Date.now();
      const config = store.read();
      emitProgress("kvm:toggle", "starting_kvm", startedAt);
      const providerOpt =
        config.modules.kvmProvider !== "deskflow"
          ? { provider: config.modules.kvmProvider }
          : {};
      const res = await kvm.start(config.split, {
        manual: true,
        windowsSshAlias: config.audio.windowsSshAlias,
        peerRelay: config.peerRelay,
        ...providerOpt,
      });
      if (res.relayError) {
        logger.warn("relay", "relay.kvm_fallback", `Windows Relay /kvm/start failed (${res.relayError}); fell back to SSH`, {
          ok: res.ok,
          meta: { action: "start", relayError: res.relayError, via: res.windowsVia },
        });
      }
      const status =
        config.modules.kvmProvider !== "deskflow"
          ? await kvm.getStatus(config.split, config.modules.kvmProvider)
          : await kvm.getStatus(config.split);
      const durationMs = Date.now() - startedAt;
      logger.record({
        level: res.ok ? "info" : "error",
        category: "kvm",
        action: "kvm.start",
        ok: res.ok,
        durationMs,
        message: res.ok
          ? status.windowsClientConnected
            ? "Deskflow KVM started and peer connected"
            : "Deskflow KVM server started (waiting for peer)"
          : `Deskflow KVM failed to start: ${res.error ?? "unknown"}`,
        meta: {
          manual: true,
          running: res.running,
          windowsSynced: res.windowsSynced,
          windowsVia: res.windowsVia,
          windowsClientConnected: status.windowsClientConnected,
          error: res.error,
        },
      });
      if (!res.ok) set.status = 502;
      emitEvent("kvm_changed", { action: "start", kvm: status });
      return { ...res, kvm: status, durationMs };
    })
    .post("/kvm/stop", async () => {
      const startedAt = Date.now();
      const config = store.read();
      emitProgress("kvm:toggle", "stopping_kvm", startedAt);
      const providerOpt =
        config.modules.kvmProvider !== "deskflow"
          ? { provider: config.modules.kvmProvider }
          : {};
      const res = await kvm.stop(config.split, {
        manual: true,
        windowsSshAlias: config.audio.windowsSshAlias,
        peerRelay: config.peerRelay,
        ...providerOpt,
      });
      if (res.relayError) {
        logger.warn("relay", "relay.kvm_fallback", `Windows Relay /kvm/stop failed (${res.relayError}); fell back to SSH`, {
          ok: res.ok,
          meta: { action: "stop", relayError: res.relayError, via: res.windowsVia },
        });
      }
      const status =
        config.modules.kvmProvider !== "deskflow"
          ? await kvm.getStatus(config.split, config.modules.kvmProvider)
          : await kvm.getStatus(config.split);
      const durationMs = Date.now() - startedAt;
      logger.record({
        level: res.ok ? "info" : "warn",
        category: "kvm",
        action: "kvm.stop",
        ok: res.ok,
        durationMs,
        message: res.ok ? "Deskflow KVM stopped" : "Deskflow KVM stop incomplete",
        meta: {
          manual: true,
          running: res.running,
          windowsSynced: res.windowsSynced,
          windowsVia: res.windowsVia,
        },
      });
      emitEvent("kvm_changed", { action: "stop", kvm: status });
      return { ...res, kvm: status, durationMs };
    })
    .get("/audio/status", async () => {
      const config = store.read();
      return { ok: true as const, audio: await audio.getStatus(config.audio) };
    })
    .post("/audio/start", async ({ set }) => {
      const startedAt = Date.now();
      const config = store.read();
      emitProgress("audio:toggle", "starting_audio", startedAt);
      const res = await audio.start(config.audio, {
        manual: true,
        direction: "auto",
        peerRelay: config.peerRelay,
      });
      if (res.relayError) {
        logger.warn("relay", "relay.audio_fallback", `Windows Relay /audio/start failed (${res.relayError}); fell back to SSH`, {
          ok: res.ok,
          meta: { action: "start", direction: res.direction, relayError: res.relayError, via: res.windowsVia },
        });
      }
      const status = await audio.getStatus(config.audio);
      const durationMs = Date.now() - startedAt;
      logger.record({
        level: res.ok ? "info" : "error",
        category: "audio",
        action: "audio.start",
        ok: res.ok,
        durationMs,
        message: res.ok
          ? `48 kHz audio bridge active (${status.state}, ${res.direction ?? "win-to-mac"})`
          : `Audio bridge start failed: ${res.error ?? "unknown"}`,
        meta: {
          manual: true,
          direction: res.direction ?? status.direction,
          state: status.state,
          windowsSynced: res.windowsSynced,
          windowsVia: res.windowsVia,
          error: res.error,
        },
      });
      if (!res.ok) set.status = 502;
      emitEvent("audio_changed", { action: "start", direction: res.direction ?? status.direction, audio: status });
      return { ...res, audio: status, durationMs };
    })
    .post("/audio/stop", async () => {
      const startedAt = Date.now();
      const config = store.read();
      emitProgress("audio:toggle", "stopping_audio", startedAt);
      const res = await audio.stop(config.audio, {
        manual: true,
        peerRelay: config.peerRelay,
      });
      if (res.relayError) {
        logger.warn("relay", "relay.audio_fallback", `Windows Relay /audio/stop failed (${res.relayError}); fell back to SSH`, {
          ok: res.ok,
          meta: { action: "stop", relayError: res.relayError, via: res.windowsVia },
        });
      }
      const status = await audio.getStatus(config.audio);
      const durationMs = Date.now() - startedAt;
      logger.record({
        level: res.ok ? "info" : "warn",
        category: "audio",
        action: "audio.stop",
        ok: res.ok,
        durationMs,
        message: res.ok ? "48 kHz audio bridge stopped" : "Audio bridge stop incomplete",
        meta: {
          manual: true,
          state: status.state,
          windowsSynced: res.windowsSynced,
          windowsVia: res.windowsVia,
          windowsRestoredMonitor: res.windowsRestoredMonitor,
        },
      });
      emitEvent("audio_changed", { action: "stop", audio: status });
      return { ...res, audio: status, durationMs };
    })
    .post("/workflow/stop-all", async () => {
      const startedAt = Date.now();
      const config = store.read();
      emitProgress("workflow:stop-all", "stopping_bridges", startedAt);
      const [kvmRes, audioRes] = await Promise.all([
        kvm.stop(config.split, {
          manual: true,
          windowsSshAlias: config.audio.windowsSshAlias,
          peerRelay: config.peerRelay,
        }),
        audio.stop(config.audio, { manual: true, peerRelay: config.peerRelay }),
      ]);
      const [kvmStatus, audioStatus] = await Promise.all([
        kvm.getStatus(config.split),
        audio.getStatus(config.audio),
      ]);
      const durationMs = Date.now() - startedAt;
      const ok = kvmRes.ok && audioRes.ok;
      logger.record({
        level: ok ? "info" : "warn",
        category: "system",
        action: "workflow.stop_all",
        ok,
        durationMs,
        message: ok ? "Stopped KVM and 48 kHz audio bridges" : "Partial stop on workflow bridges",
        meta: {
          kvmRunning: kvmStatus.serverRunning,
          kvmVia: kvmRes.windowsVia,
          audioState: audioStatus.state,
          audioVia: audioRes.windowsVia,
        },
      });
      emitEvent("kvm_changed", { action: "stop", kvm: kvmStatus });
      emitEvent("audio_changed", { action: "stop", audio: audioStatus });
      return {
        ok,
        kvm: kvmStatus,
        audio: audioStatus,
        durationMs,
      };
    })
    .post("/kvm/swap-layout", async () => {
      const startedAt = Date.now();
      invalidateDdcCache();
      emitProgress("kvm:swap", "swapping_sides", startedAt);
      const cur = store.read();
      let nextLayout: SplitLayout = cur.split.layout === "mac-left" ? "mac-right" : "mac-left";
      let pbpSwapped = false;
      const usbBefore = await checkUsb();

      const display = await checkDisplay();
      let inPbp = display.pbpDetected;
      if (!inPbp && cur.split.pbpOnVcp) {
        const pbpCheck = await readBestVcp(cur, cur.split.pbpOnVcp, {
          timeoutMs: 900,
          learnSilent: true,
        });
        if (typeof pbpCheck.current === "number" && pbpCheck.current > 0) {
          inPbp = true;
        }
      }

      if (inPbp && cur.split.pbpSwapVcp && cur.split.pbpSwapValue !== null) {
        const swapRes = await writeBestVcp(cur, cur.split.pbpSwapVcp, cur.split.pbpSwapValue, {
          learnSilent: true,
        });
        pbpSwapped = swapRes.ok;
        if (pbpSwapped) {
          await waitMs(1100);
          const macUsbCode =
            cur.modes.mac.usbVcp &&
            cur.modes.mac.usbValue !== null &&
            cur.modes.mac.usbValue !== undefined
              ? parseIntStrict(cur.modes.mac.usbVcp, 0, 255)
              : null;
          if (
            macUsbCode !== null &&
            cur.modes.mac.usbValue !== null &&
            cur.modes.mac.usbValue !== undefined &&
            !DANGEROUS_VCP_CODES.has(macUsbCode)
          ) {
            await writeBestVcp(cur, toHexByte(macUsbCode), cur.modes.mac.usbValue, {
              learnSilent: true,
            });
          }

          // Align Deskflow edge with the actual 0x60 Main input after hardware PBP swap
          const cur60 = await readBestVcp(cur, "0x60", { timeoutMs: 900, learnSilent: true });
          const mainInput = typeof cur60.current === "number" ? cur60.current : null;
          if (
            mainInput === cur.modes.mac.inputVcp ||
            (typeof cur.modes.mac.usbBounceInputVcp === "number" &&
              mainInput === cur.modes.mac.usbBounceInputVcp)
          ) {
            nextLayout = "mac-left";
          } else if (mainInput === cur.modes.windows.inputVcp) {
            nextLayout = "mac-right";
          }
          const dispAfter = await checkDisplay();
          if (dispAfter.ghostExtendedRisk) {
            await ddc.run(["mirror"]);
          }
        }
      }

      let usbAfter = await checkUsb();
      if (pbpSwapped) {
        if (nextLayout === "mac-right" && usbBefore.hubAttachedToMac && usbAfter.hubAttachedToMac) {
          await waitMs(400);
          for (let i = 0; i < 5; i++) {
            usbAfter = await checkUsb();
            if (!usbAfter.hubAttachedToMac) break;
            if (i < 4) await waitMs(350);
          }
        } else if (nextLayout === "mac-left" && !usbBefore.hubAttachedToMac && !usbAfter.hubAttachedToMac) {
          await waitMs(400);
          for (let i = 0; i < 6; i++) {
            usbAfter = await checkUsb();
            if (usbAfter.hubAttachedToMac) break;
            if (i < 5) await waitMs(350);
          }
        }
      }
      const usbMovedToPeer = Boolean(pbpSwapped && nextLayout === "mac-right" && !usbAfter.hubAttachedToMac);

      const next = store.patch({
        split: {
          ...cur.split,
          layout: nextLayout,
          subtitle:
            nextLayout === "mac-left"
              ? "Primary Left · Peer Right + LAN KVM"
              : "Peer Left · Primary Right + LAN KVM",
        },
      });

      const beforeStatus = await kvm.getStatus(next.split);
      await kvm.writeConfigs(next.split);
      if (beforeStatus.serverRunning) {
        await kvm.restart(next.split, {
          windowsSshAlias: next.audio.windowsSshAlias,
          peerRelay: next.peerRelay,
        });
      }

      let afterAudio: Awaited<ReturnType<AudioController["getStatus"]>> | undefined;
      if (pbpSwapped && usbAfter.hubAttachedToMac !== usbBefore.hubAttachedToMac) {
        const curAudio = await audio.getStatus(next.audio);
        if (
          usbAfter.hubAttachedToMac &&
          audio.ensureMacOutput &&
          next.audio.outputDevice &&
          next.audio.outputDevice !== "System Default"
        ) {
          await audio.ensureMacOutput(next.audio);
        }
        if (curAudio.active && next.modules.audio && next.modules.audioProvider === "sonobus-aoo") {
          await audio.start(next.audio, {
            direction: "auto",
            peerRelay: next.peerRelay,
          });
        }
        afterAudio = await audio.getStatus(next.audio);
        emitEvent("audio_changed", {
          action: afterAudio.active ? "start" : "stop",
          audio: afterAudio,
        });
      }

      const afterStatus = await kvm.getStatus(next.split);
      const durationMs = Date.now() - startedAt;
      if (usbMovedToPeer) {
        logger.warn(
          "kvm",
          "kvm.swap_usb_detached",
          `Swapped layout to ${nextLayout}; monitor USB hub moved to Peer Host`,
          {
            durationMs,
            meta: {
              layout: nextLayout,
              hubAttachedToMac: usbAfter.hubAttachedToMac,
              serverRunning: afterStatus.serverRunning,
            },
          }
        );
      } else {
        logger.info("kvm", "kvm.swap_layout", `Swapped layout to ${nextLayout}`, {
          durationMs,
          meta: { layout: nextLayout, pbpSwapped, serverRunning: afterStatus.serverRunning },
        });
      }
      emitEvent("state_changed", {
        reason: "kvm_swap",
        layout: nextLayout,
        usbMovedToPeer,
      });
      return {
        ok: true as const,
        layout: nextLayout,
        pbpSwapped,
        usbMovedToPeer,
        usbHub: usbAfter,
        ...(afterAudio ? { audio: afterAudio } : {}),
        kvm: afterStatus,
        config: redactConfig(next),
        durationMs,
      };
    })
    .post("/windows/wake", async ({ set }) => {
      const startedAt = Date.now();
      const cfg = store.read();
      const peerMac =
        cfg.hosts.find((h) => h.role === "peer" && h.wolMac)?.wolMac ??
        cfg.hosts.find((h) => h.wolMac)?.wolMac;
      const res = await kvm.wakeWindows({ mac: peerMac, ddc });
      const durationMs = Date.now() - startedAt;
      logger.record({
        level: res.ok ? "info" : "error",
        category: "kvm",
        action: "wol.wake",
        ok: res.ok,
        durationMs,
        message: res.ok
          ? `Manual Wake-on-LAN sent via ${res.via}`
          : `Manual Wake-on-LAN failed: ${res.error ?? "error"}`,
        meta: { via: res.via, error: res.error },
      });
      if (!res.ok) set.status = 502;
      return { ...res, durationMs };
    });
}
