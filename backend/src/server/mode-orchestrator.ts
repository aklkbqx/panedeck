import {
  DANGEROUS_VCP_CODES,
  normalizeAllowedPeerUrl,
  parseIntStrict,
  toHexByte,
} from "../config";
import type { LogLevel } from "../logger";
import type {
  AppContext,
  ModeDiagnosticHint,
  ModeInputDiagnostics,
} from "./context";

/** Executes the 2-phase hardware mode switch (Phase 1 video/PBP switch, Phase 2 USB/KVM/audio sync). */
export async function executeModeSwitch(
  ctx: AppContext,
  modeId: string,
  opts: {
    inputVcp?: number | string;
    syncQuery?: string;
    syncBody?: boolean;
  },
  set: { status?: number | string }
) {
  const {
    deps,
    ddc,
    kvm,
    audio,
    store,
    logger,
    checkUsb,
    checkDisplay,
    holdWake,
    waitMs,
    emitEvent,
    emitProgress,
    emitSyncStatus,
    runtime,
    invalidateDdcCache,
    isPeerRelayConfigured,
    isLocalDdcSilentFast,
    readBestVcp,
    writeBestVcp,
  } = ctx;

  const startedAt = Date.now();
  if (modeId !== "mac" && modeId !== "split" && modeId !== "windows") {
    set.status = 400;
    return { ok: false, error: "invalid_mode" };
  }
  const waitForSync = opts.syncQuery === "1" || opts.syncBody === true;
  invalidateDdcCache();
  const myGen = ++runtime.transitionGen;
  const isStale = () => myGen !== runtime.transitionGen;
  let transitionSucceeded = false;
  let handedOffToPhase2 = false;
  let releaseWake: (() => void) | null = null;
  deps.onModeTransitionStart?.(modeId);

  try {
    const config = store.read();
    const steps: Array<{
      target: string;
      vcp: string;
      value: number;
      ok: boolean;
      durationMs: number;
      error?: string;
    }> = [];
    const timings: Record<string, number> = {};
    let usedRelay = false;

    const sendViaBest = async (
      vcpHex: string,
      val: number,
      preferPeer: boolean
    ): Promise<{ ok: boolean; via: "local" | "windows-relay"; durationMs: number; error?: string }> => {
      const res = await writeBestVcp(config, vcpHex, val, { preferPeer });
      if (res.via === "windows-relay" && res.ok) {
        usedRelay = true;
      }
      if (res.peerError) {
        const actionDesc = res.localError !== undefined ? "fallback VCP" : "VCP";
        logger.warn(
          "relay",
          "relay.vcp_error",
          `Peer Relay ${actionDesc} ${vcpHex}=${val} failed: ${res.peerError}`,
          {
            ok: false,
            durationMs: res.peerDurationMs,
            meta: {
              code: vcpHex,
              value: val,
              error: res.peerError,
              ...(res.localError !== undefined ? { localError: res.localError } : {}),
            },
          }
        );
      }
      if (!res.ok && res.via === "local") {
        logger.error("ddc", "ddc.set_error", `Local DDC VCP ${vcpHex}=${val} failed: ${String(res.error ?? "ddc_failed")}`, {
          ok: false,
          durationMs: res.durationMs,
          meta: { code: vcpHex, value: val, error: res.error },
        });
      }
      return {
        ok: res.ok,
        via: res.via,
        durationMs: res.durationMs,
        error: res.error,
      };
    };

    const runStep = async (vcpHex: string, val: number, preferPeer = false) => {
      const res = await sendViaBest(vcpHex, val, preferPeer);
      steps.push({
        target: res.via,
        vcp: vcpHex,
        value: val,
        ok: res.ok,
        durationMs: res.durationMs,
        error: res.error,
      });
      return res;
    };

    const waitUntil = async (
      initialDelayMs: number,
      intervalMs: number,
      maxChecks: number,
      checkFn: () => Promise<boolean>
    ) => {
      if (initialDelayMs > 0) await waitMs(initialDelayMs);
      for (let i = 0; i < maxChecks; i++) {
        if (isStale()) return false;
        if (await checkFn()) return true;
        if (i + 1 < maxChecks) await waitMs(intervalMs);
      }
      return false;
    };

    if (modeId === "split") {
      emitProgress("mode:split", "checking_usb", startedAt);
      kvm.clearManualOverride();
      audio.clearManualOverride();

      const splitDisplayInit = await checkDisplay();
      if (splitDisplayInit.asleep || splitDisplayInit.physicalCount === 0) {
        releaseWake = holdWake(14);
        await ddc.run(["wake"]);
        await waitMs(250);
      }

      const targetInput = config.modes.mac.inputVcp;
      const bounceVcp = config.modes.mac.usbBounceInputVcp;
      let usbBounced = false;
      let inputOk = true;

      // Ensure monitor USB Hub is attached to Primary Host before enabling PBP
      const tUsb = Date.now();
      const usbBefore = await checkUsb();
      if (
        !usbBefore.hubAttachedToMac &&
        typeof bounceVcp === "number" &&
        bounceVcp !== targetInput
      ) {
        emitProgress("mode:split", "usb_bounce", startedAt);
        const bounceStep = await runStep("0x60", bounceVcp, false);
        if (bounceStep.ok) {
          usbBounced = true;
          await waitUntil(700, 320, 14, async () => (await checkUsb()).hubAttachedToMac);
        }
        const dpStep = await runStep("0x60", targetInput, false);
        inputOk = dpStep.ok;
        if (dpStep.ok) {
          if (releaseWake) await ddc.run(["wake"]);
          await waitMs(1200);
        }
      } else {
        const probe = await readBestVcp(config, "0x60", { timeoutMs: 900 });
        const curIn = typeof probe.current === "number" ? probe.current : null;
        if (
          !usbBefore.hubAttachedToMac ||
          !probe.ok ||
          (curIn !== null && curIn !== targetInput)
        ) {
          emitProgress("mode:split", "switching_input", startedAt);
          const preferPeerForSplit =
            (!probe.ok ||
              probe.via === "windows-relay" ||
              curIn === config.modes.windows.inputVcp ||
              isLocalDdcSilentFast(config)) &&
            isPeerRelayConfigured(config);
          const dpStep = await runStep("0x60", targetInput, preferPeerForSplit);
          inputOk = dpStep.ok;
          if (dpStep.ok) {
            if (releaseWake) await ddc.run(["wake"]);
            if (!usbBefore.hubAttachedToMac) {
              await waitUntil(
                400,
                350,
                18,
                async () => (await checkUsb()).hubAttachedToMac
              );
            } else if (curIn !== targetInput) {
              await waitMs(900);
            }
          }
        }
      }
      timings.usbAndInputMs = Date.now() - tUsb;

      const tPbp = Date.now();
      let pbpVcpSent = false;
      let mirroredFixed = false;
      let splitTransitionNotified = false;
      const notifySplitTransition = () => {
        if (splitTransitionNotified) return;
        splitTransitionNotified = true;
        deps.onModeTransition?.("split");
      };
      const displayBefore = await checkDisplay();
      if (!displayBefore.pbpDetected && config.split.pbpOnVcp && config.split.pbpOnValue !== null) {
        emitProgress("mode:split", "enabling_pbp", startedAt);
        const pbpStep = await runStep(
          config.split.pbpOnVcp,
          config.split.pbpOnValue,
          isLocalDdcSilentFast(config)
        );
        pbpVcpSent = pbpStep.ok;
        if (pbpStep.ok) {
          notifySplitTransition();
          await waitUntil(750, 350, 8, async () => (await checkDisplay()).pbpDetected);
        }
      }
      timings.pbpMs = Date.now() - tPbp;

      // Collapse dual-cable extended ghost screen so cursor edges align
      emitProgress("mode:split", "aligning_mirror", startedAt);
      const mirrorRes = await ddc.run(["mirror"]);
      mirroredFixed = mirrorRes.ok !== false && Number(mirrorRes.mirroredCount ?? 0) > 0;
      if (mirroredFixed) await waitMs(400);

      // Auto-align Split layout with physical Left (Main) input readback from 0x60
      let activeSplit = config.split;
      const post60 = await readBestVcp(config, "0x60", { timeoutMs: 900 });
      const leftInput = typeof post60.current === "number" ? post60.current : null;
      const physicalLayout =
        leftInput === config.modes.windows.inputVcp
          ? "mac-right"
          : leftInput === config.modes.mac.inputVcp ||
              (typeof config.modes.mac.usbBounceInputVcp === "number" &&
                leftInput === config.modes.mac.usbBounceInputVcp)
            ? "mac-left"
            : null;
      if (physicalLayout && physicalLayout !== activeSplit.layout) {
        const synced = store.patch({
          split: {
            ...activeSplit,
            layout: physicalLayout,
            subtitle:
              physicalLayout === "mac-left"
                ? "Primary Left · Peer Right + LAN KVM"
                : "Peer Left · Primary Right + LAN KVM",
          },
        });
        activeSplit = synced.split;
      }

      const displayAfterPhase1 = await checkDisplay();
      const splitDisplayOk =
        inputOk &&
        (pbpVcpSent ||
          displayBefore.pbpDetected ||
          displayAfterPhase1.pbpDetected ||
          !activeSplit.pbpOnVcp);
      const phase1DisplayMs = Date.now() - startedAt;
      timings.phase1DisplayMs = phase1DisplayMs;

      if (splitDisplayOk) {
        transitionSucceeded = true;
        runtime.lastConfirmedMode = "split";
        notifySplitTransition();
      }

      logger.record({
        level: splitDisplayOk ? "info" : "error",
        category: "mode",
        action: "mode.switch",
        ok: splitDisplayOk,
        durationMs: phase1DisplayMs,
        message: splitDisplayOk
          ? `Display switched to Split PBP 50:50 (${activeSplit.layout}, Phase 1)`
          : "Split PBP display switch failed",
        meta: {
          phase: 1,
          mode: "split",
          layout: activeSplit.layout,
          phase1DisplayMs,
          pbpVcpSent,
          pbpDetected: displayAfterPhase1.pbpDetected,
          usbBounced,
          mirroredFixed,
          usedRelay,
          timings,
          steps,
        },
      });

      if (!splitDisplayOk) {
        set.status = 502;
        const [finalUsb, windowsReachable, kvmStatus, audioStatus] = await Promise.all([
          checkUsb(),
          kvm.probeWindows(activeSplit),
          kvm.getStatus(activeSplit),
          audio.getStatus(config.audio),
        ]);
        emitEvent("state_changed", { reason: "mode_switch", mode: "split", ok: false });
        return {
          ok: false,
          mode: "split" as const,
          syncing: false,
          syncId: myGen,
          phase1DisplayMs,
          inputVcp: targetInput,
          inputHex: toHexByte(targetInput),
          usbBounced,
          hubAttachedToMac: finalUsb.hubAttachedToMac,
          usedRelay,
          pbpVcpSent,
          mirroredFixed,
          deskflowRunning: kvmStatus.serverRunning,
          deskflowStopped: false,
          audioActive: audioStatus.active,
          audioState: audioStatus.state,
          pbpDetected: displayAfterPhase1.pbpDetected,
          manualPbpHint: !pbpVcpSent && !displayAfterPhase1.pbpDetected,
          windowsReachable,
          layout: activeSplit.layout,
          kvm: kvmStatus,
          audio: audioStatus,
          usbHub: finalUsb,
          display: displayAfterPhase1,
          durationMs: phase1DisplayMs,
          timings,
          steps,
        };
      }

      const kvmActiveByModule =
        config.modules.kvm &&
        config.modules.kvmProvider !== "none" &&
        config.modules.kvmProvider !== "hardware-usb" &&
        activeSplit.autoManageDeskflow;
      const audioActiveByModule =
        config.modules.audio && config.modules.audioProvider !== "none";
      const audioSonoBusManaged =
        audioActiveByModule &&
        config.modules.audioProvider === "sonobus-aoo" &&
        config.audio.autoManageWithMode;
      const syncTargets = {
        usb: false,
        kvm: kvmActiveByModule,
        audio: audioActiveByModule && config.audio.autoManageWithMode,
      };
      const runSplitPhase2 = async () => {
        const phase2StartedAt = Date.now();
        let deskflowStopped = false;
        let deskflowRunning = false;
        let deskflowError: string | undefined;
        let audioActive = false;
        let audioState: "streaming" | "waiting-windows" | "stopped" = "stopped";
        let audioError: string | undefined;
        let kvmVia: string | undefined;
        let audioVia: string | undefined;
        const relayErrors: string[] = [];

        try {
          if (isStale()) return null;
          emitSyncStatus({
            active: true,
            syncId: myGen,
            mode: "split",
            phase: "syncing_bridges",
            startedAt: phase2StartedAt,
            targets: syncTargets,
          });

          const kvmTask = (async () => {
            if (!config.modules.kvm || config.modules.kvmProvider === "none" || config.modules.kvmProvider === "hardware-usb") {
              deskflowStopped = true;
              return { ok: true, running: false, error: undefined };
            }
            const kvmOpts = {
              windowsSshAlias: config.audio.windowsSshAlias,
              peerRelay: config.peerRelay,
              ...(config.modules.kvmProvider !== "deskflow"
                ? { provider: config.modules.kvmProvider }
                : {}),
            };
            if (activeSplit.autoStartDeskflowOnSplit && activeSplit.autoManageDeskflow) {
              const r = await kvm.start(activeSplit, kvmOpts);
              kvmVia = r.windowsVia;
              if (r.relayError) relayErrors.push(`kvm:${r.relayError}`);
              return r;
            }
            const curKvm = await kvm.getStatus(activeSplit);
            if (isStale()) return { ok: true, running: curKvm.serverRunning, error: undefined };
            if (curKvm.serverRunning) {
              const stopRes = await kvm.stop(activeSplit, kvmOpts);
              deskflowStopped = !stopRes.running;
              kvmVia = stopRes.windowsVia;
              if (stopRes.relayError) relayErrors.push(`kvm:${stopRes.relayError}`);
              return { ok: stopRes.ok, running: stopRes.running, error: stopRes.error };
            }
            deskflowStopped = true;
            return { ok: true, running: false, error: undefined };
          })();

          const audioTask = (async () => {
            if (!audioActiveByModule) {
              return {
                ok: true,
                active: false,
                state: "stopped" as const,
                error: undefined as string | undefined,
              };
            }
            if (
              !isStale() &&
              audio.ensureMacOutput &&
              config.audio.outputDevice &&
              config.audio.outputDevice !== "System Default"
            ) {
              const hubNow = await checkUsb();
              if (!hubNow.hubAttachedToMac) {
                await waitUntil(250, 350, 12, async () => (await checkUsb()).hubAttachedToMac);
              }
              for (let i = 0; i < 6; i++) {
                if (isStale()) break;
                const restored = await audio.ensureMacOutput(config.audio);
                if (restored.ok) break;
                if (i < 5) await waitMs(300);
              }
            }
            if (isStale()) {
              return {
                ok: true,
                active: false,
                state: "stopped" as const,
                error: undefined as string | undefined,
              };
            }
            if (!audioSonoBusManaged) {
              const ast = await audio.getStatus(config.audio);
              return {
                ok: true,
                active: ast.active,
                state: ast.state,
                error: undefined as string | undefined,
              };
            }
            const r = await audio.start(config.audio, {
              direction: "auto",
              peerRelay: config.peerRelay,
            });
            audioVia = r.windowsVia;
            if (r.relayError) relayErrors.push(`audio:${r.relayError}`);
            return r;
          })();

          const [dfRes, audioRes] = await Promise.all([kvmTask, audioTask]);
          if (isStale()) return null;

          deskflowRunning = dfRes.running;
          deskflowError = dfRes.error;
          audioActive = audioRes.active;
          audioState = audioRes.state;
          audioError = audioRes.error;

          if (relayErrors.length > 0) {
            logger.warn("relay", "relay.bridge_fallback", `Split Phase 2 Relay fallback (${relayErrors.join(", ")})`, {
              ok: true,
              meta: { mode: "split", relayErrors, kvmVia, audioVia },
            });
          }

          const [finalUsb, displayAfter, windowsReachable, kvmStatus, audioStatus] =
            await Promise.all([
              checkUsb(),
              checkDisplay(),
              kvm.probeWindows(activeSplit),
              kvm.getStatus(activeSplit),
              audio.getStatus(config.audio),
            ]);
          if (isStale()) return null;

          const phase2SyncMs = Date.now() - phase2StartedAt;
          timings.bridgesMs = phase2SyncMs;
          timings.phase2SyncMs = phase2SyncMs;

          logger.record({
            level: "info",
            category: "mode",
            action: "mode.sync",
            ok: true,
            durationMs: phase2SyncMs,
            message: `Split PBP Phase 2 synced (Deskflow ${deskflowRunning ? "on" : "off"}, Audio ${audioState})`,
            meta: {
              phase: 2,
              mode: "split",
              layout: activeSplit.layout,
              phase1DisplayMs,
              phase2SyncMs,
              deskflowRunning,
              deskflowStopped,
              kvmVia,
              audioState,
              audioVia,
              relayErrors: relayErrors.length ? relayErrors : undefined,
              hubAttachedToMac: finalUsb.hubAttachedToMac,
            },
          });

          emitEvent("kvm_changed", { action: deskflowRunning ? "start" : "stop", kvm: kvmStatus });
          emitEvent("audio_changed", { action: audioActive ? "start" : "stop", audio: audioStatus });
          emitSyncStatus(
            {
              active: false,
              syncId: myGen,
              mode: "split",
              phase: "done",
              startedAt: null,
              targets: { usb: false, kvm: false, audio: false },
            },
            {
              phase1DisplayMs,
              phase2SyncMs,
              kvm: kvmStatus,
              audio: audioStatus,
              usbHub: finalUsb,
              display: displayAfter,
              deskflowRunning,
              deskflowStopped,
              audioActive,
              audioState,
            }
          );
          emitEvent("state_changed", { reason: "mode_sync", mode: "split", ok: true });

          return {
            phase2SyncMs,
            deskflowRunning,
            deskflowStopped,
            deskflowError,
            audioActive,
            audioState,
            audioError,
            finalUsb,
            displayAfter,
            windowsReachable,
            kvmStatus,
            audioStatus,
          };
        } finally {
          releaseWake?.();
          releaseWake = null;
          if (!isStale() && runtime.activeSyncState.active && runtime.activeSyncState.syncId === myGen) {
            emitSyncStatus({
              active: false,
              syncId: myGen,
              mode: null,
              phase: null,
              startedAt: null,
              targets: { usb: false, kvm: false, audio: false },
            });
          }
          deps.onModeTransitionEnd?.("split", !isStale());
        }
      };

      handedOffToPhase2 = true;
      const phase2Promise = runSplitPhase2();

      if (!waitForSync) {
        void phase2Promise.catch(() => undefined);
        emitEvent("state_changed", { reason: "mode_phase1", mode: "split", ok: true });
        return {
          ok: true,
          mode: "split" as const,
          syncing: true,
          syncId: myGen,
          syncTargets,
          phase1DisplayMs,
          inputVcp: targetInput,
          inputHex: toHexByte(targetInput),
          usbBounced,
          usedRelay,
          pbpVcpSent,
          mirroredFixed,
          pbpDetected: displayAfterPhase1.pbpDetected,
          manualPbpHint: !pbpVcpSent && !displayAfterPhase1.pbpDetected,
          layout: activeSplit.layout,
          display: displayAfterPhase1,
          durationMs: phase1DisplayMs,
          timings,
          steps,
        };
      }

      const p2 = await phase2Promise;
      const totalMs = Date.now() - startedAt;
      return {
        ok: true,
        mode: "split" as const,
        syncing: false,
        syncId: myGen,
        phase1DisplayMs,
        phase2SyncMs: p2?.phase2SyncMs ?? 0,
        inputVcp: targetInput,
        inputHex: toHexByte(targetInput),
        usbBounced,
        hubAttachedToMac: p2?.finalUsb.hubAttachedToMac ?? true,
        usedRelay,
        pbpVcpSent,
        mirroredFixed,
        deskflowRunning: p2?.deskflowRunning ?? false,
        deskflowStopped: p2?.deskflowStopped ?? false,
        deskflowError: p2?.deskflowError,
        audioActive: p2?.audioActive ?? false,
        audioState: p2?.audioState ?? ("stopped" as const),
        audioError: p2?.audioError,
        pbpDetected: p2?.displayAfter.pbpDetected ?? displayAfterPhase1.pbpDetected,
        manualPbpHint: !pbpVcpSent && !(p2?.displayAfter.pbpDetected ?? displayAfterPhase1.pbpDetected),
        windowsReachable: p2?.windowsReachable ?? false,
        layout: activeSplit.layout,
        kvm: p2?.kvmStatus,
        audio: p2?.audioStatus,
        usbHub: p2?.finalUsb,
        display: p2?.displayAfter ?? displayAfterPhase1,
        durationMs: totalMs,
        timings,
        steps,
      };
    }

    // Single-host fullscreen modes: mac or windows
    emitProgress(`mode:${modeId}`, "checking_display", startedAt);
    kvm.clearManualOverride();
    audio.clearManualOverride();
    const mode = config.modes[modeId];
    const targetInput =
      opts.inputVcp !== undefined
        ? parseIntStrict(opts.inputVcp, 0, 255)
        : mode.inputVcp;
    if (targetInput === null) {
      set.status = 400;
      return { ok: false, error: "invalid_input_vcp" };
    }

    const tPbpExit = Date.now();
    const displayBefore = await checkDisplay();
    if (modeId === "mac" && (displayBefore.asleep || displayBefore.physicalCount === 0)) {
      releaseWake = holdWake(14);
      await ddc.run(["wake"]);
      await waitMs(250);
    }
    let pbpExited = false;
    let localDdcSilent = isLocalDdcSilentFast(config);
    let modeTransitionNotified = false;
    const notifyModeTransition = () => {
      if (modeTransitionNotified) return;
      modeTransitionNotified = true;
      deps.onModeTransition?.(modeId);
    };
    if (config.split.pbpOffVcp && config.split.pbpOffValue !== null) {
      let shouldExitPbp = displayBefore.pbpDetected;
      if (!shouldExitPbp) {
        const pbpCheck = await readBestVcp(config, config.split.pbpOffVcp, { timeoutMs: 900 });
        if (!pbpCheck.ok) {
          localDdcSilent = true;
        } else {
          if (pbpCheck.via === "windows-relay") localDdcSilent = true;
          if (typeof pbpCheck.current === "number" && pbpCheck.current > 0) {
            shouldExitPbp = true;
          }
        }
      }
      if (shouldExitPbp) {
        emitProgress(`mode:${modeId}`, "exiting_pbp", startedAt);
        const offRes = await runStep(
          config.split.pbpOffVcp,
          config.split.pbpOffValue,
          localDdcSilent
        );
        if (offRes.ok) {
          pbpExited = true;
          if (offRes.via === "windows-relay") {
            localDdcSilent = true;
          }
          notifyModeTransition();
          if (modeId === "windows" || (modeId === "mac" && config.split.layout === "mac-right")) {
            // Leave PBP quickly when switching away or while Main input is Peer Host
            await waitMs(1100);
          } else {
            await waitUntil(750, 350, 7, async () => {
              const d = await checkDisplay();
              return !d.pbpDetected && d.physicalCount > 0 && !d.asleep;
            });
          }
        }
      }
    }
    timings.pbpExitMs = Date.now() - tPbpExit;

    let preferPeerForSwitch = false;
    if (isPeerRelayConfigured(config)) {
      if (localDdcSilent || isLocalDdcSilentFast(config)) {
        preferPeerForSwitch = true;
      } else if (modeId === "mac") {
        const probe = await readBestVcp(config, "0x60", { timeoutMs: 900 });
        const localCur = typeof probe.current === "number" ? probe.current : null;
        if (!probe.ok || probe.via === "windows-relay" || localCur === config.modes.windows.inputVcp) {
          preferPeerForSwitch = true;
        }
      }
    }

    const usbCodeNum =
      mode.usbVcp && mode.usbValue !== null && mode.usbValue !== undefined
        ? parseIntStrict(mode.usbVcp, 0, 255)
        : null;
    const usbVcpConfigured =
      usbCodeNum !== null &&
      mode.usbValue !== null &&
      mode.usbValue !== undefined &&
      !DANGEROUS_VCP_CODES.has(usbCodeNum);
    let usbVcpSent = false;

    if (usbVcpConfigured && usbCodeNum !== null && mode.usbValue !== null && mode.usbValue !== undefined) {
      emitProgress(`mode:${modeId}`, "routing_usb_vcp", startedAt);
      const uRes = await runStep(toHexByte(usbCodeNum), mode.usbValue, preferPeerForSwitch);
      usbVcpSent = uRes.ok;
      await waitMs(140);
    }

    let usbBounced = false;
    const bounceVcp = mode.usbBounceInputVcp;
    const tUsbBounce = Date.now();
    if (modeId === "mac" && typeof bounceVcp === "number" && bounceVcp !== targetInput) {
      const usbBefore = await checkUsb();
      if (!usbBefore.hubAttachedToMac) {
        emitProgress("mode:mac", "usb_bounce", startedAt);
        const bounceStep = await runStep("0x60", bounceVcp, preferPeerForSwitch);
        if (bounceStep.ok) {
          usbBounced = true;
          await waitUntil(700, 320, 14, async () => (await checkUsb()).hubAttachedToMac);
        }
      }
    } else if (
      modeId === "windows" &&
      typeof bounceVcp === "number" &&
      bounceVcp !== targetInput
    ) {
      emitProgress("mode:windows", "usb_bounce", startedAt);
      const bounceStep = await runStep("0x60", bounceVcp, false);
      if (bounceStep.ok) {
        usbBounced = true;
        await waitMs(600);
      }
    }
    timings.usbBounceMs = Date.now() - tUsbBounce;

    emitProgress(`mode:${modeId}`, "switching_input", startedAt);
    const tSwitch = Date.now();
    const inputStep = await runStep(
      "0x60",
      targetInput,
      usbBounced ? false : preferPeerForSwitch
    );
    timings.inputSwitchMs = Date.now() - tSwitch;
    if (inputStep.ok) {
      transitionSucceeded = true;
      runtime.lastConfirmedMode = modeId;
      notifyModeTransition();
    }

    const pictureSteps: Array<[string, number]> = [];
    if (typeof mode.brightness === "number") pictureSteps.push(["0x10", mode.brightness]);
    if (typeof mode.contrast === "number") pictureSteps.push(["0x12", mode.contrast]);
    if (typeof mode.smartImage === "number") pictureSteps.push(["0xDC", mode.smartImage]);
    if (typeof mode.colorTemp === "number") pictureSteps.push(["0x14", mode.colorTemp]);

    if (pictureSteps.length > 0 && inputStep.ok) {
      const preferPeerForPicture = modeId === "windows" && config.peerRelay.enabled;
      if (usedRelay || preferPeerForPicture || usbBounced) await waitMs(350);
      for (const [vcpHex, val] of pictureSteps) {
        await runStep(vcpHex, val, preferPeerForPicture);
      }
    }

    const phase1DisplayMs = Date.now() - startedAt;
    timings.phase1DisplayMs = phase1DisplayMs;

    logger.record({
      level: inputStep.ok ? "info" : "error",
      category: "mode",
      action: "mode.switch",
      ok: inputStep.ok,
      durationMs: phase1DisplayMs,
      message: inputStep.ok
        ? `Display switched to ${modeId} (${toHexByte(targetInput)}, Phase 1)`
        : `Failed switching display to ${modeId}`,
      meta: {
        phase: 1,
        mode: modeId,
        inputHex: toHexByte(targetInput),
        phase1DisplayMs,
        pbpExited,
        usbBounced,
        usbVcpConfigured,
        usbVcpSent,
        usedRelay,
        timings,
        steps,
      },
    });

    // Return 502 immediately on Phase 1 failure with zero bridge side effects
    if (!inputStep.ok) {
      const [finalUsb, kvmStatus, audioStatus] = await Promise.all([
        checkUsb(),
        kvm.getStatus(config.split),
        audio.getStatus(config.audio),
      ]);
      const failedDiagnostics: ModeInputDiagnostics | undefined =
        modeId === "windows"
          ? {
              videoSwitched: false,
              usbMoved: false,
              hubAttachedToMac: finalUsb.hubAttachedToMac,
              attachedPeripherals: finalUsb.peripherals,
              usbVcpConfigured,
              usbVcpSent,
              deskflowFallbackActive: false,
              deskflowClientConnected: kvmStatus.windowsClientConnected,
              windowsReachable: kvmStatus.windowsReachable,
              peerRelayEnabled: config.peerRelay.enabled,
              hints: [],
            }
          : undefined;
      set.status = 502;
      emitEvent("state_changed", { reason: "mode_switch", mode: modeId, ok: false });
      return {
        ok: false,
        mode: modeId,
        syncing: false,
        syncId: myGen,
        phase1DisplayMs,
        inputVcp: targetInput,
        inputHex: toHexByte(targetInput),
        pbpExited,
        usbBounced,
        hubAttachedToMac: finalUsb.hubAttachedToMac,
        moved: false,
        usedRelay,
        deskflowStopped: false,
        deskflowFallback: false,
        deskflowClientConnected: kvmStatus.windowsClientConnected,
        audioActive: audioStatus.active,
        audioStopped: false,
        audioState: audioStatus.state,
        inputDiagnostics: failedDiagnostics,
        kvm: kvmStatus,
        audio: audioStatus,
        usbHub: finalUsb,
        durationMs: phase1DisplayMs,
        timings,
        steps,
      };
    }

    const kvmActiveByModule =
      config.modules.kvm &&
      config.modules.kvmProvider !== "none" &&
      config.modules.kvmProvider !== "hardware-usb" &&
      config.split.autoManageDeskflow;
    const audioActiveByModule =
      config.modules.audio && config.modules.audioProvider !== "none";
    const audioSonoBusManaged =
      audioActiveByModule &&
      config.modules.audioProvider === "sonobus-aoo" &&
      config.audio.autoManageWithMode;
    const syncTargets = {
      usb: modeId === "windows",
      kvm: kvmActiveByModule,
      audio: audioActiveByModule && config.audio.autoManageWithMode,
    };

    const runSingleModePhase2 = async () => {
      const phase2StartedAt = Date.now();
      let deskflowStopped = false;
      let deskflowFallback = false;
      let deskflowClientConnected = false;
      let deskflowError: string | undefined;
      let audioActive = false;
      let audioStopped = false;
      let audioState: "streaming" | "waiting-windows" | "stopped" = "stopped";
      let usbLockedReason: "osd_kvm_locked_on_mac" | undefined;
      let inputDiagnostics: ModeInputDiagnostics | undefined;
      let kvmVia: string | undefined;
      let audioVia: string | undefined;
      const relayErrors: string[] = [];

      try {
        if (isStale()) return null;

        if (modeId === "mac") {
          emitSyncStatus({
            active: true,
            syncId: myGen,
            mode: "mac",
            phase: "syncing_bridges",
            startedAt: phase2StartedAt,
            targets: syncTargets,
          });
          const [kvmStopRes, audioStopRes] = await Promise.all([
            kvmActiveByModule
              ? kvm.stop(config.split, {
                  windowsSshAlias: config.audio.windowsSshAlias,
                  peerRelay: config.peerRelay,
                  ...(config.modules.kvmProvider !== "deskflow"
                    ? { provider: config.modules.kvmProvider }
                    : {}),
                })
              : Promise.resolve(null),
            audioSonoBusManaged
              ? audio.stop(config.audio, { peerRelay: config.peerRelay })
              : Promise.resolve(null),
          ]);
          if (isStale()) return null;

          if (kvmStopRes) {
            deskflowStopped = !kvmStopRes.running;
            kvmVia = kvmStopRes.windowsVia;
            if (kvmStopRes.relayError) relayErrors.push(`kvm:${kvmStopRes.relayError}`);
          }
          if (audioStopRes) {
            audioActive = audioStopRes.active;
            audioStopped = !audioStopRes.active;
            audioState = audioStopRes.state;
            audioVia = audioStopRes.windowsVia;
            if (audioStopRes.relayError) relayErrors.push(`audio:${audioStopRes.relayError}`);
          } else {
            const ast = await audio.getStatus(config.audio);
            audioActive = ast.active;
            audioState = ast.state;
          }
          if (!isStale()) {
            const dNow = await checkDisplay();
            if (dNow.asleep || dNow.physicalCount === 0) {
              if (!releaseWake) releaseWake = holdWake(10);
              await waitMs(900);
              await ddc.run(["wake"]);
              await waitUntil(250, 250, 10, async () => {
                const d = await checkDisplay();
                return !d.asleep && d.physicalCount > 0;
              });
            } else if (releaseWake) {
              await ddc.run(["wake"]);
            }
          }
          if (!isStale()) {
            const hubNow = await checkUsb();
            if (!hubNow.hubAttachedToMac) {
              await waitUntil(250, 350, 18, async () => (await checkUsb()).hubAttachedToMac);
            }
          }
          if (
            !isStale() &&
            audio.ensureMacOutput &&
            config.audio.outputDevice &&
            config.audio.outputDevice !== "System Default"
          ) {
            for (let i = 0; i < 8; i++) {
              if (isStale()) break;
              const restored = await audio.ensureMacOutput(config.audio);
              if (restored.ok) break;
              if (i < 7) await waitMs(350);
            }
          }
          const dispAfter = await checkDisplay();
          if (!isStale() && dispAfter.ghostExtendedRisk) {
            await ddc.run(["mirror"]);
          }
        } else {
          emitSyncStatus({
            active: true,
            syncId: myGen,
            mode: "windows",
            phase: "verifying_usb",
            startedAt: phase2StartedAt,
            targets: syncTargets,
          });
          const tUsbPoll = Date.now();
          let finalHub = await checkUsb();
          let detachedAfterPoll = false;
          if (finalHub.hubAttachedToMac) {
            for (let i = 0; i < 21; i++) {
              if (isStale()) return null;
              await waitMs(300);
              if (isStale()) return null;
              finalHub = await checkUsb();
              if (!finalHub.hubAttachedToMac) {
                detachedAfterPoll = true;
                break;
              }
            }
          }
          if (detachedAfterPoll) {
            await waitMs(300);
          }
          if (isStale()) return null;

          // Retry dedicated usbVcp from peer side if USB stayed on Primary Host
          if (
            finalHub.hubAttachedToMac &&
            usbVcpConfigured &&
            usbCodeNum !== null &&
            mode.usbValue !== null &&
            mode.usbValue !== undefined &&
            config.peerRelay.enabled &&
            normalizeAllowedPeerUrl(config.peerRelay.windowsUrl)
          ) {
            const retryRes = await runStep(toHexByte(usbCodeNum), mode.usbValue, true);
            if (isStale()) return null;
            if (retryRes.ok) {
              usbVcpSent = true;
              await waitMs(450);
              if (isStale()) return null;
              finalHub = await checkUsb();
            }
          }
          timings.usbVerifyMs = Date.now() - tUsbPoll;
          if (isStale()) return null;

          emitSyncStatus({
            active: true,
            syncId: myGen,
            mode: "windows",
            phase: "syncing_bridges",
            startedAt: phase2StartedAt,
            targets: { usb: false, kvm: syncTargets.kvm, audio: syncTargets.audio },
          });

          const kvmPromise = !finalHub.hubAttachedToMac
            ? kvmActiveByModule
              ? kvm
                  .stop(config.split, {
                    windowsSshAlias: config.audio.windowsSshAlias,
                    peerRelay: config.peerRelay,
                    ...(config.modules.kvmProvider !== "deskflow"
                      ? { provider: config.modules.kvmProvider }
                      : {}),
                  })
                  .then((r) => {
                    deskflowStopped = !r.running;
                    kvmVia = r.windowsVia;
                    if (r.relayError) relayErrors.push(`kvm:${r.relayError}`);
                  })
              : Promise.resolve()
            : (() => {
                usbLockedReason = "osd_kvm_locked_on_mac";
                return kvmActiveByModule
                  ? kvm
                      .start(config.split, {
                        windowsSshAlias: config.audio.windowsSshAlias,
                        peerRelay: config.peerRelay,
                        ...(config.modules.kvmProvider !== "deskflow"
                          ? { provider: config.modules.kvmProvider }
                          : {}),
                      })
                      .then((r) => {
                        deskflowFallback = r.running;
                        deskflowClientConnected = Boolean(
                          r.windowsClientConnected ?? r.windowsSynced
                        );
                        deskflowError = r.error;
                        kvmVia = r.windowsVia;
                        if (r.relayError) relayErrors.push(`kvm:${r.relayError}`);
                      })
                  : Promise.resolve();
              })();

          const audioPromise = audioSonoBusManaged
            ? config.audio.audioOnWindowsMode
              ? audio
                  .start(config.audio, {
                    direction: !finalHub.hubAttachedToMac ? "auto" : "win-to-mac",
                    peerRelay: config.peerRelay,
                  })
                  .then((r) => {
                    audioActive = r.active;
                    audioState = r.state;
                    audioVia = r.windowsVia;
                    if (r.relayError) relayErrors.push(`audio:${r.relayError}`);
                    if (r.error === "mac_loopback_missing") {
                      logger.warn(
                        "audio",
                        "audio.loopback_missing",
                        `Mac loopback device (${config.audio.macLoopbackDevice ?? "BlackHole 2ch"}) not installed; install BlackHole 2ch to stream Mac audio to Windows`,
                        { ok: false, meta: { direction: "mac-to-win", mode: "windows" } }
                      );
                    }
                  })
              : audio.stop(config.audio, { peerRelay: config.peerRelay }).then((r) => {
                  audioActive = r.active;
                  audioStopped = !r.active;
                  audioState = r.state;
                  audioVia = r.windowsVia;
                  if (r.relayError) relayErrors.push(`audio:${r.relayError}`);
                })
            : audio.getStatus(config.audio).then((ast) => {
                audioActive = ast.active;
                audioState = ast.state;
              });

          await Promise.all([kvmPromise, audioPromise]);
        }

        if (isStale()) return null;

        if (relayErrors.length > 0) {
          logger.warn("relay", "relay.bridge_fallback", `${modeId} Phase 2 Relay fallback (${relayErrors.join(", ")})`, {
            ok: true,
            meta: { mode: modeId, relayErrors, kvmVia, audioVia },
          });
        }

        const [finalUsb, kvmStatus, audioStatus] = await Promise.all([
          checkUsb(),
          kvm.getStatus(config.split),
          audio.getStatus(config.audio),
        ]);
        if (isStale()) return null;

        const moved = modeId === "mac" ? finalUsb.hubAttachedToMac : !finalUsb.hubAttachedToMac;
        if (modeId === "windows") {
          const hints: ModeDiagnosticHint[] = [];
          if (!moved) {
            hints.push("set_osd_kvm_auto", "check_usb_b_cable");
            if (!usbVcpConfigured) hints.push("configure_usb_vcp");
            if (deskflowFallback) {
              hints.push(
                kvmStatus.windowsClientConnected || deskflowClientConnected
                  ? "deskflow_cursor_edge"
                  : "deskflow_client_offline"
              );
            }
            if (!config.peerRelay.enabled) hints.push("enable_peer_relay");
          }
          inputDiagnostics = {
            videoSwitched: true,
            usbMoved: moved,
            hubAttachedToMac: finalUsb.hubAttachedToMac,
            attachedPeripherals: finalUsb.peripherals,
            usbVcpConfigured,
            usbVcpSent,
            usbLockedReason,
            deskflowFallbackActive: deskflowFallback,
            deskflowClientConnected: kvmStatus.windowsClientConnected || deskflowClientConnected,
            deskflowError,
            windowsReachable: kvmStatus.windowsReachable,
            peerRelayEnabled: config.peerRelay.enabled,
            hints,
          };
        }

        const phase2SyncMs = Date.now() - phase2StartedAt;
        timings.bridgesMs = phase2SyncMs;
        timings.phase2SyncMs = phase2SyncMs;

        const syncLogLevel: LogLevel = modeId === "windows" && !moved ? "warn" : "info";
        logger.record({
          level: syncLogLevel,
          category: "mode",
          action: "mode.sync",
          ok: true,
          durationMs: phase2SyncMs,
          message:
            modeId === "windows" && !moved
              ? `Windows Phase 2 synced, but USB hub stayed on Primary Host (${usbLockedReason ?? "locked"})`
              : `${modeId} Phase 2 synced (USB ${moved ? "synced" : "pending"}, Audio ${audioState})`,
          meta: {
            phase: 2,
            mode: modeId,
            phase1DisplayMs,
            phase2SyncMs,
            moved,
            hubAttachedToMac: finalUsb.hubAttachedToMac,
            usbLockedReason,
            deskflowStopped,
            deskflowFallback,
            deskflowClientConnected: kvmStatus.windowsClientConnected || deskflowClientConnected,
            kvmVia,
            audioState,
            audioVia,
            relayErrors: relayErrors.length ? relayErrors : undefined,
            inputDiagnostics,
          },
        });

        emitEvent("kvm_changed", { action: kvmStatus.serverRunning ? "start" : "stop", kvm: kvmStatus });
        emitEvent("audio_changed", { action: audioStatus.active ? "start" : "stop", audio: audioStatus });
        if (inputDiagnostics) {
          emitEvent("mode_diagnostics", {
            syncId: myGen,
            mode: modeId,
            diagnostics: inputDiagnostics,
          });
        }
        emitSyncStatus(
          {
            active: false,
            syncId: myGen,
            mode: modeId,
            phase: "done",
            startedAt: null,
            targets: { usb: false, kvm: false, audio: false },
          },
          {
            phase1DisplayMs,
            phase2SyncMs,
            moved,
            hubAttachedToMac: finalUsb.hubAttachedToMac,
            usbHub: finalUsb,
            kvm: kvmStatus,
            audio: audioStatus,
            inputDiagnostics,
          }
        );
        emitEvent("state_changed", { reason: "mode_sync", mode: modeId, ok: true });

        return {
          phase2SyncMs,
          moved,
          finalUsb,
          kvmStatus,
          audioStatus,
          deskflowStopped,
          deskflowFallback,
          deskflowClientConnected: kvmStatus.windowsClientConnected || deskflowClientConnected,
          deskflowError,
          audioActive,
          audioStopped,
          audioState,
          usbLockedReason,
          inputDiagnostics,
        };
      } finally {
        releaseWake?.();
        releaseWake = null;
        if (!isStale() && runtime.activeSyncState.active && runtime.activeSyncState.syncId === myGen) {
          emitSyncStatus({
            active: false,
            syncId: myGen,
            mode: null,
            phase: null,
            startedAt: null,
            targets: { usb: false, kvm: false, audio: false },
          });
        }
        deps.onModeTransitionEnd?.(modeId, !isStale());
      }
    };

    handedOffToPhase2 = true;
    const phase2Promise = runSingleModePhase2();

    if (!waitForSync) {
      void phase2Promise.catch(() => undefined);
      emitEvent("state_changed", { reason: "mode_phase1", mode: modeId, ok: true });
      return {
        ok: true,
        mode: modeId,
        syncing: true,
        syncId: myGen,
        syncTargets,
        phase1DisplayMs,
        inputVcp: targetInput,
        inputHex: toHexByte(targetInput),
        pbpExited,
        usbBounced,
        usedRelay,
        durationMs: phase1DisplayMs,
        timings,
        steps,
      };
    }

    const p2 = await phase2Promise;
    const totalMs = Date.now() - startedAt;
    return {
      ok: true,
      mode: modeId,
      syncing: false,
      syncId: myGen,
      phase1DisplayMs,
      phase2SyncMs: p2?.phase2SyncMs ?? 0,
      inputVcp: targetInput,
      inputHex: toHexByte(targetInput),
      pbpExited,
      usbBounced,
      hubAttachedToMac: p2?.finalUsb.hubAttachedToMac ?? true,
      moved: p2?.moved ?? false,
      usedRelay,
      deskflowStopped: p2?.deskflowStopped ?? false,
      deskflowFallback: p2?.deskflowFallback ?? false,
      deskflowClientConnected: p2?.deskflowClientConnected ?? false,
      deskflowError: p2?.deskflowError,
      audioActive: p2?.audioActive ?? false,
      audioStopped: p2?.audioStopped ?? false,
      audioState: p2?.audioState ?? ("stopped" as const),
      usbLockedReason: p2?.usbLockedReason,
      inputDiagnostics: p2?.inputDiagnostics,
      kvm: p2?.kvmStatus,
      audio: p2?.audioStatus,
      usbHub: p2?.finalUsb,
      durationMs: totalMs,
      timings,
      steps,
    };
  } finally {
    if (!handedOffToPhase2) {
      releaseWake?.();
      releaseWake = null;
      deps.onModeTransitionEnd?.(modeId, transitionSucceeded);
    }
    invalidateDdcCache();
  }
}
