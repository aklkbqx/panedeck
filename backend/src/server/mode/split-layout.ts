import type { MonitorConfig, SplitLayout } from "../../config";
import type { AppContext } from "../context";

const DEFAULT_SPLIT_SUBTITLES = new Set([
  "",
  "Primary Left · Peer Right + LAN KVM",
  "Peer Left · Primary Right + LAN KVM",
  "Mac Left · Windows Right + Deskflow",
  "Windows Left · Mac Right + Deskflow",
]);

/**
 * Infers the physical Split PBP Left/Right host order from a `0x60` readback + USB hub state.
 * Returns `null` when the readback is indeterminate (e.g. Apple Silicon local phantom `0x60=17` while USB hub is on Primary).
 */
export function inferPhysicalSplitLayout(params: {
  config: MonitorConfig;
  mainInput: number | null;
  via?: string;
  hubAttachedToMac: boolean;
}): SplitLayout | null {
  const { config, mainInput, via, hubAttachedToMac } = params;
  if (mainInput === null) return null;
  if (
    mainInput === config.modes.mac.inputVcp ||
    (typeof config.modes.mac.usbBounceInputVcp === "number" &&
      mainInput === config.modes.mac.usbBounceInputVcp)
  ) {
    // Philips 499P9H reports 0x60=16 on both ports in active Split PBP even when mac-right (hubAttachedToMac=false).
    const osdKvmAuto =
      !config.modes.mac.usbVcp &&
      !config.modes.windows.usbVcp &&
      config.modes.mac.usbBounceInputVcp == null;
    if (osdKvmAuto && !hubAttachedToMac) {
      return null;
    }
    return "mac-left";
  }
  if (mainInput === config.modes.windows.inputVcp) {
    if (via !== "windows-relay" && hubAttachedToMac) {
      return null;
    }
    return "mac-right";
  }
  return null;
}

/** Updates `config.split.layout` and default split subtitle in the store. */
export function applySyncedSplitLayout(ctx: AppContext, nextLayout: SplitLayout): MonitorConfig {
  return ctx.store.update((latest) => {
    const keepCustomSubtitle = !DEFAULT_SPLIT_SUBTITLES.has((latest.split.subtitle ?? "").trim());
    return {
      split: {
        ...latest.split,
        layout: nextLayout,
        subtitle: keepCustomSubtitle
          ? latest.split.subtitle
          : nextLayout === "mac-left"
            ? "Primary Left · Peer Right + LAN KVM"
            : "Peer Left · Primary Right + LAN KVM",
      },
    };
  });
}
