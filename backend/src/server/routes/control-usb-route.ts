import { DANGEROUS_VCP_CODES, parseIntStrict, toHexByte, type MonitorConfig } from "../../config";
import type { AppContext } from "../context";
import { withPhase1Lock } from "../mode/concurrency";
import { invalidateStateProbeCaches } from "../state-probe-cache";

interface UsbRouteBody {
  target: "mac" | "windows";
  returnToInput?: number | string;
}

function createUsbVcpSender(ctx: AppContext, config: MonitorConfig) {
  const sendVcpWithRelay = async (
    codeHex: string,
    value: number
  ): Promise<{ ok: boolean; error?: string }> => {
    const wr = await ctx.writeBestVcp(config, codeHex, value);
    if (wr.ok) return { ok: true };
    if (wr.peerError) {
      ctx.logger.warn("relay", "relay.usb_vcp_error", `Peer Relay USB VCP ${codeHex}=${value} failed: ${wr.peerError}`, {
        ok: false,
        durationMs: wr.peerDurationMs,
        meta: { code: codeHex, value, error: wr.peerError, localError: wr.localError },
      });
    }
    return { ok: false, error: wr.error ?? "ddc_failed" };
  };

  const sendConfiguredUsbVcp = async (modeCfg: MonitorConfig["modes"]["mac"]) => {
    if (!modeCfg.usbVcp || modeCfg.usbValue === null || modeCfg.usbValue === undefined) return false;
    const code = parseIntStrict(modeCfg.usbVcp, 0, 255);
    if (code === null || DANGEROUS_VCP_CODES.has(code)) return false;
    const r = await sendVcpWithRelay(toHexByte(code), modeCfg.usbValue);
    return r.ok;
  };

  return { sendVcpWithRelay, sendConfiguredUsbVcp };
}

async function routeUsbToMac(
  ctx: AppContext,
  config: MonitorConfig,
  body: UsbRouteBody,
  startedAt: number,
  set: { status?: number | string }
) {
  const { sendVcpWithRelay, sendConfiguredUsbVcp } = createUsbVcpSender(ctx, config);
  const usbVcpSent = await sendConfiguredUsbVcp(config.modes.mac);
  const explicitReturnInput = parseIntStrict(body.returnToInput, 0, 255);
  const finalInput = explicitReturnInput ?? config.modes.mac.inputVcp;

  if (usbVcpSent) {
    let hubAttachedAfterUsbVcp = false;
    await ctx.waitMs(200);
    for (let i = 0; i < 6; i++) {
      const hub = await ctx.checkUsb();
      if (hub.hubAttachedToMac) {
        hubAttachedAfterUsbVcp = true;
        break;
      }
      if (i < 5) await ctx.waitMs(250);
    }

    if (hubAttachedAfterUsbVcp || config.modes.mac.usbBounceInputVcp === null) {
      let returnFailed: string | undefined;
      if (explicitReturnInput !== null) {
        const rFinal = await sendVcpWithRelay("0x60", explicitReturnInput);
        if (!rFinal.ok) returnFailed = String(rFinal.error ?? "return_input_failed");
      }
      const finalHub = await ctx.checkUsb();
      const moved = hubAttachedAfterUsbVcp || finalHub.hubAttachedToMac;
      const durationMs = Date.now() - startedAt;
      if (returnFailed) {
        ctx.logger.error("usb", "usb.route", `USB routed via VCP, but failed returning input to ${toHexByte(finalInput)}`, {
          durationMs,
          meta: { target: "mac", error: returnFailed, moved, finalInputHex: toHexByte(finalInput) },
        });
        set.status = 502;
        return {
          ok: false,
          target: "mac" as const,
          finalInputHex: toHexByte(finalInput),
          hubAttachedToMac: finalHub.hubAttachedToMac,
          usbVcpSent,
          moved,
          error: returnFailed,
          usbHub: finalHub,
          durationMs,
        };
      }
      ctx.logger.record({
        level: moved ? "info" : "warn",
        category: "usb",
        action: "usb.route",
        ok: moved,
        durationMs,
        message: moved ? "USB hub routed to Primary Host" : "USB hub stayed on Peer Host (OSD KVM locked)",
        meta: { target: "mac", usbVcpSent, moved, peripherals: finalHub.peripherals.length },
      });
      ctx.emitEvent("state_changed", { reason: "usb_route", target: "mac", moved });
      return {
        ok: true,
        target: "mac" as const,
        finalInputHex: toHexByte(finalInput),
        hubAttachedToMac: finalHub.hubAttachedToMac,
        usbVcpSent,
        moved,
        reason: moved ? undefined : "osd_kvm_locked_on_windows",
        usbHub: finalHub,
        durationMs,
      };
    }
  }

  const inferredUsbcInput =
    config.inputs.find(
      (inp) => /usb-?c|type-?c/i.test(inp.id) || /usb-?c|type-?c/i.test(inp.portLabel)
    )?.vcpValue ?? null;
  const configuredBounce =
    typeof config.modes.mac.usbBounceInputVcp === "number"
      ? config.modes.mac.usbBounceInputVcp
      : inferredUsbcInput;
  const firstInput = configuredBounce !== null ? configuredBounce : finalInput;

  ctx.armLocalDdcQuietWindow(5500);
  const releaseWake = ctx.holdWake(14);
  try {
    const r1 = await sendVcpWithRelay("0x60", firstInput);
    if (!r1.ok) {
      const durationMs = Date.now() - startedAt;
      ctx.logger.error("usb", "usb.route", "Failed USB bounce to Primary Host", {
        durationMs,
        meta: { target: "mac", error: r1.error },
      });
      set.status = 502;
      return { ok: false, moved: false, error: String(r1.error ?? "usb_bounce_failed") };
    }

    let hubAttached = false;
    await ctx.waitMs(700);
    for (let i = 0; i < 12; i++) {
      const hub = await ctx.checkUsb();
      if (hub.hubAttachedToMac) {
        hubAttached = true;
        break;
      }
      await ctx.waitMs(320);
    }

    let returnFailed: string | undefined;
    if (finalInput !== firstInput) {
      const rFinal = await sendVcpWithRelay("0x60", finalInput);
      if (!rFinal.ok) returnFailed = String(rFinal.error ?? "return_input_failed");
    }

    const finalHub = await ctx.checkUsb();
    const moved = hubAttached || finalHub.hubAttachedToMac;
    const durationMs = Date.now() - startedAt;
    if (returnFailed) {
      ctx.logger.error("usb", "usb.route", `USB bounce moved, but failed returning input to ${toHexByte(finalInput)}`, {
        durationMs,
        meta: { target: "mac", error: returnFailed, moved, finalInputHex: toHexByte(finalInput) },
      });
      set.status = 502;
      return {
        ok: false,
        target: "mac" as const,
        ...(configuredBounce !== null ? { bouncedVia: toHexByte(configuredBounce) } : {}),
        finalInputHex: toHexByte(finalInput),
        hubAttachedToMac: finalHub.hubAttachedToMac,
        usbVcpSent,
        moved,
        error: returnFailed,
        usbHub: finalHub,
        durationMs,
      };
    }

    ctx.logger.record({
      level: moved ? "info" : "warn",
      category: "usb",
      action: "usb.route",
      ok: moved,
      durationMs,
      message: moved ? "USB hub routed to Primary Host" : "USB hub stayed on Peer Host (OSD KVM locked)",
      meta: { target: "mac", usbVcpSent, moved, peripherals: finalHub.peripherals.length },
    });
    ctx.emitEvent("state_changed", { reason: "usb_route", target: "mac", moved });
    return {
      ok: true,
      target: "mac" as const,
      ...(configuredBounce !== null ? { bouncedVia: toHexByte(configuredBounce) } : {}),
      finalInputHex: toHexByte(finalInput),
      hubAttachedToMac: finalHub.hubAttachedToMac,
      usbVcpSent,
      moved,
      reason: moved ? undefined : "osd_kvm_locked_on_windows",
      usbHub: finalHub,
      durationMs,
    };
  } finally {
    releaseWake();
  }
}

async function routeUsbToWindows(
  ctx: AppContext,
  config: MonitorConfig,
  body: UsbRouteBody,
  startedAt: number,
  set: { status?: number | string }
) {
  const { sendVcpWithRelay, sendConfiguredUsbVcp } = createUsbVcpSender(ctx, config);
  const usbVcpSent = await sendConfiguredUsbVcp(config.modes.windows);
  const winInput = config.modes.windows.inputVcp ?? 17;
  const returnTo = parseIntStrict(body.returnToInput, 0, 255);
  const bounceInput =
    config.modes.windows.usbBounceInputVcp ??
    config.modes.mac.usbBounceInputVcp ??
    (config.modes.mac.inputVcp !== winInput ? config.modes.mac.inputVcp : null);
  let bouncedVia: string | undefined;

  if (!usbVcpSent && typeof bounceInput === "number" && bounceInput !== winInput) {
    const probe = await ctx.readBestVcp(config, "0x60", { timeoutMs: 1800 });
    let curIn = typeof probe.current === "number" ? probe.current : null;
    if (curIn === null && ctx.runtime.lastConfirmedMode === "windows") curIn = winInput;
    if (curIn === winInput) {
      const bounceStep = await sendVcpWithRelay("0x60", bounceInput);
      if (bounceStep.ok) {
        bouncedVia = toHexByte(bounceInput);
        await ctx.waitMs(650);
      }
    }
  }

  const rWin = await sendVcpWithRelay("0x60", winInput);
  if (!rWin.ok) {
    ctx.invalidateDdcCache();
    const durationMs = Date.now() - startedAt;
    ctx.logger.error("usb", "usb.route", "Failed routing USB to Peer Host", {
      durationMs,
      meta: { target: "windows", error: rWin.error },
    });
    set.status = 502;
    return { ok: false, moved: false, error: String(rWin.error ?? "usb_win_failed") };
  }

  let movedToWin = false;
  await ctx.waitMs(600);
  for (let i = 0; i < 6; i++) {
    const hub = await ctx.checkUsb();
    if (!hub.hubAttachedToMac) {
      movedToWin = true;
      break;
    }
    await ctx.waitMs(300);
  }

  let returnFailed: string | undefined;
  if (returnTo !== null && returnTo !== winInput) {
    const rReturn = await sendVcpWithRelay("0x60", returnTo);
    if (!rReturn.ok) returnFailed = String(rReturn.error ?? "return_input_failed");
  }
  ctx.invalidateDdcCache();
  const finalHub = await ctx.checkUsb();
  const moved = movedToWin || !finalHub.hubAttachedToMac;
  const durationMs = Date.now() - startedAt;
  if (returnFailed) {
    ctx.logger.error("usb", "usb.route", `USB routed to Peer Host, but failed returning input to ${toHexByte(returnTo!)}`, {
      durationMs,
      meta: { target: "windows", error: returnFailed, moved, finalInputHex: toHexByte(returnTo!) },
    });
    set.status = 502;
    return {
      ok: false,
      target: "windows" as const,
      ...(bouncedVia ? { bouncedVia } : {}),
      finalInputHex: toHexByte(returnTo ?? winInput),
      hubAttachedToMac: finalHub.hubAttachedToMac,
      usbVcpSent,
      moved,
      error: returnFailed,
      usbHub: finalHub,
      durationMs,
    };
  }
  ctx.logger.record({
    level: moved ? "info" : "warn",
    category: "usb",
    action: "usb.route",
    ok: moved,
    durationMs,
    message: moved
      ? "USB hub routed to Peer Host"
      : "USB hub stayed locked on Primary Host (check monitor OSD KVM=Auto & USB-B cable)",
    meta: { target: "windows", usbVcpSent, ...(bouncedVia ? { bouncedVia } : {}), moved, peripherals: finalHub.peripherals.length },
  });
  ctx.emitEvent("state_changed", { reason: "usb_route", target: "windows", moved });
  return {
    ok: true,
    target: "windows" as const,
    ...(bouncedVia ? { bouncedVia } : {}),
    finalInputHex: toHexByte(returnTo ?? winInput),
    hubAttachedToMac: finalHub.hubAttachedToMac,
    usbVcpSent,
    moved,
    reason: moved ? undefined : "osd_kvm_locked_on_mac",
    usbHub: finalHub,
    durationMs,
  };
}

export async function handlePostUsbRoute(
  ctx: AppContext,
  body: UsbRouteBody,
  set: { status?: number | string }
) {
  const modeHint = body.target === "mac" ? "mac" : "windows";
  let routeSucceeded = false;
  ctx.deps.onModeTransitionStart?.(modeHint);
  try {
    return await withPhase1Lock(ctx.runtime, "svc:0", async () => {
      const startedAt = Date.now();
      ctx.invalidateDdcCache();
      invalidateStateProbeCaches(ctx.runtime);
      try {
        const config = ctx.store.read();
        ctx.emitProgress(`usb:${body.target}`, "routing_usb", startedAt);
        const result =
          body.target === "mac"
            ? await routeUsbToMac(ctx, config, body, startedAt, set)
            : await routeUsbToWindows(ctx, config, body, startedAt, set);
        routeSucceeded = Boolean((result as { ok?: boolean }).ok);
        return result;
      } finally {
        ctx.invalidateDdcCache();
        invalidateStateProbeCaches(ctx.runtime);
      }
    });
  } finally {
    ctx.deps.onModeTransitionEnd?.(modeHint, routeSucceeded);
  }
}
