import {
  COLOR_TEMP_MODES,
  type ActiveMode,
  type ConnectedDisplay,
  type InputEntry,
  type MonitorStatePayload,
  type SplitLayout,
} from "../../lib/api";

const EMPTY_CONNECTED_DISPLAYS: ConnectedDisplay[] = [];

export interface ActiveDisplayTarget {
  id?: string;
  serviceIndex: number | null;
  ddcSupported: boolean;
  transport?: string;
}

export function deriveActiveDisplay(
  state: MonitorStatePayload | null,
  selectedServiceIndex: number | null
): {
  displays: ConnectedDisplay[];
  activeDisplay: ConnectedDisplay | null;
  activeServiceIndex: number | null;
  activeDisplayTarget: ActiveDisplayTarget;
} {
  const displays = state?.displays ?? EMPTY_CONNECTED_DISPLAYS;
  const activeDisplay =
    displays.find((d) =>
      selectedServiceIndex !== null
        ? (d.serviceIndex ?? d.index) === selectedServiceIndex
        : (d.serviceIndex ?? d.index) === state?.selectedServiceIndex
    ) ??
    displays.find((d) => d.isMain && !d.builtin) ??
    displays[0] ??
    null;

  const activeServiceIndex =
    selectedServiceIndex ?? activeDisplay?.serviceIndex ?? state?.selectedServiceIndex ?? null;
  const targetServiceIndex = displays.length > 1 ? activeServiceIndex : null;
  const ddcOnline = Boolean(state?.ddc?.ok && state?.ddc?.responsive !== false);
  const relayDdcForPrimary =
    ddcOnline &&
    state?.ddc?.via === "windows-relay" &&
    (selectedServiceIndex === null || selectedServiceIndex === 0);
  const dispSvcIdx = activeDisplay ? (activeDisplay.serviceIndex ?? activeDisplay.index) : null;
  const expectedStateSvcIdx = selectedServiceIndex ?? dispSvcIdx ?? 0;
  const ddcMatchesDisplay =
    activeDisplay !== null &&
    (state?.selectedServiceIndex == null || state.selectedServiceIndex === expectedStateSvcIdx) &&
    (selectedServiceIndex === null || dispSvcIdx === selectedServiceIndex);
  const unprobedDdcOnline =
    activeDisplay !== null && activeDisplay.ddcSupported == null && ddcOnline && ddcMatchesDisplay;
  const ddcSupported = activeDisplay
    ? activeDisplay.ddcSupported === true || unprobedDdcOnline || relayDdcForPrimary
    : true;
  const transport =
    activeDisplay?.ddcSupported === true
      ? activeDisplay.transport
      : relayDdcForPrimary
        ? "windows-relay"
        : unprobedDdcOnline
          ? (state?.ddc?.transport ?? activeDisplay?.transport)
          : (activeDisplay?.transport ?? state?.ddc?.transport);

  return {
    displays,
    activeDisplay,
    activeServiceIndex,
    activeDisplayTarget: {
      id: activeDisplay?.id,
      serviceIndex: targetServiceIndex,
      ddcSupported,
      transport,
    },
  };
}

export function buildSelectableAudioOutputs(state: MonitorStatePayload | null): {
  selectedOutput: string;
  options: Array<{ value: string; label: string }>;
} {
  const audio = state?.audio;
  const loopbackName = (
    audio?.macLoopbackDevice ||
    state?.config.audio?.macLoopbackDevice ||
    "BlackHole 2ch"
  )
    .trim()
    .toLowerCase();
  const isLoopback = (name: string | undefined | null) => {
    const clean = name?.trim().toLowerCase();
    return !clean || clean === loopbackName;
  };
  const available = Array.from(
    new Set((audio?.availableOutputs ?? []).map((n) => n.trim()).filter((n) => !isLoopback(n)))
  );
  const candidate = [audio?.macDefaultOutput, audio?.outputDevice].find(
    (x): x is string => Boolean(x && !isLoopback(x))
  );
  const selectedOutput = candidate ?? available[0] ?? "System Default";
  const merged =
    selectedOutput !== "System Default" &&
    !isLoopback(selectedOutput) &&
    !available.includes(selectedOutput)
      ? [selectedOutput, ...available]
      : available;
  return {
    selectedOutput,
    options: merged.map((name) => ({ value: name, label: name })),
  };
}

export interface StageAspectMeta {
  label: string;
  frameClass: string;
  standColumnClass: string;
  standFootClass: string;
}

export interface StageGlassOptics {
  clampedBrightness: number;
  tintColor: string;
  backlightOpacity: number;
  contentOpacity: number;
  kelvinLabel: string | null;
}

export interface StageTelemetry {
  activeMode: ActiveMode;
  isSplit: boolean;
  isWin: boolean;
  layout: SplitLayout;
  macLabel: string;
  winLabel: string;
  macPortLabel: string;
  winPortLabel: string;
  macInputVcp: number | undefined;
  winInputVcp: number | undefined;
  activeInputVal: number | null;
  hubOnMac: boolean;
  peripheralCount: number;
  kvmModuleEnabled: boolean;
  kvmRunning: boolean;
  kvmLive: boolean;
  cursorActiveHost: "mac" | "windows" | null;
  cursorLocked: boolean;
  audioModuleEnabled: boolean;
  audioActive: boolean;
  audioLive: boolean;
  audioDirShort: string | null;
  hz: string | null;
  resDisplay: string;
  splitResWide: string;
  splitResCompact: string;
  ddcViaRelay: boolean;
  asleep: boolean;
  edidMissing: boolean;
  ghostRisk: boolean;
  colorTempCode: number | undefined;
  colorTempLabel: string | null;
  modelStamp: string;
  aspectRatio: string;
}

const TRANSITION_PREFIXES = ["mode:", "usb:", "input:", "preset:", "kvm:", "audio:"] as const;
const TRANSITION_EXACT = new Set(["workflow:stop-all", "display:mirror", "display:retrain", "win:wake"]);

export function isStageHardwareTransitioning(busyAction: string | null): boolean {
  if (!busyAction) return false;
  if (TRANSITION_EXACT.has(busyAction)) return true;
  return TRANSITION_PREFIXES.some((prefix) => busyAction.startsWith(prefix));
}

export function formatShortPort(label: string): string {
  return label.replace(/^DisplayPort\b/i, "DP").trim();
}

export function resolveStageAspect(
  aspectRatio: string | null | undefined,
  pixelWidth?: number | null,
  pixelHeight?: number | null,
  compact = false
): StageAspectMeta {
  const raw = (aspectRatio ?? "").trim();
  const ratio =
    pixelWidth && pixelHeight && pixelHeight > 0 ? pixelWidth / pixelHeight : undefined;

  const isSuperWide =
    /^32\s*:\s*9$/i.test(raw) || (ratio !== undefined && ratio >= 3.0) || !raw;
  if (isSuperWide) {
    return {
      label: raw || "32:9",
      frameClass: compact
        ? "min-h-[144px] sm:aspect-[32/10] sm:min-h-[156px]"
        : "min-h-[156px] sm:aspect-[32/10] sm:min-h-[172px] lg:aspect-[32/9.5] lg:min-h-[184px]",
      standColumnClass: compact ? "h-2 w-12" : "h-2.5 w-16",
      standFootClass: compact ? "h-[2px] w-24" : "h-[2px] w-36",
    };
  }

  const isUltrawide = /^21\s*:\s*9$/i.test(raw) || (ratio !== undefined && ratio >= 2.15);
  if (isUltrawide) {
    return {
      label: raw || "21:9",
      frameClass: compact
        ? "min-h-[148px] sm:aspect-[21/9]"
        : "min-h-[172px] sm:aspect-[21/9] lg:max-h-[248px]",
      standColumnClass: compact ? "h-2 w-11" : "h-2.5 w-14",
      standFootClass: compact ? "h-[2px] w-22" : "h-[2px] w-32",
    };
  }

  return {
    label: raw || "16:9",
    frameClass: compact
      ? "min-h-[152px] sm:aspect-[16/9] sm:max-h-[220px]"
      : "min-h-[180px] sm:aspect-[16/9] sm:max-h-[256px]",
    standColumnClass: compact ? "h-2 w-10" : "h-2.5 w-12",
    standFootClass: compact ? "h-[2px] w-20" : "h-[2px] w-28",
  };
}

export function computeGlassOptics(
  brightness: number,
  colorTempCode: number | undefined,
  asleep: boolean
): StageGlassOptics {
  const clampedBrightness = Math.max(0, Math.min(100, Math.round(brightness)));
  const kelvinLabel =
    COLOR_TEMP_MODES.find((c) => c.value === colorTempCode)?.label ?? null;

  let tintColor = "rgba(236, 240, 246, 1)";
  switch (colorTempCode) {
    case 0x04: // 5000K Warm
      tintColor = "rgba(255, 206, 150, 1)";
      break;
    case 0x05: // 6500K Neutral D65
      tintColor = "rgba(240, 244, 248, 1)";
      break;
    case 0x06: // 7500K Cool
      tintColor = "rgba(212, 232, 255, 1)";
      break;
    case 0x08: // 9300K Studio Cool
      tintColor = "rgba(182, 214, 255, 1)";
      break;
    case 0x01: // sRGB
      tintColor = "rgba(244, 245, 247, 1)";
      break;
    default:
      tintColor = "rgba(236, 240, 246, 1)";
      break;
  }

  if (asleep) {
    return {
      clampedBrightness,
      tintColor,
      backlightOpacity: 0.015,
      contentOpacity: 0.42,
      kelvinLabel,
    };
  }

  const backlightOpacity = Number((0.025 + (clampedBrightness / 100) * 0.12).toFixed(3));
  const contentOpacity = Number((0.78 + (clampedBrightness / 100) * 0.22).toFixed(3));

  return {
    clampedBrightness,
    tintColor,
    backlightOpacity,
    contentOpacity,
    kelvinLabel,
  };
}

export function resolvePortRailInputs(state: MonitorStatePayload | null): InputEntry[] {
  const inputs = state?.config.inputs ?? [];
  const seen = new Set<number>();
  const deduped: InputEntry[] = [];
  for (const inp of inputs) {
    if (seen.has(inp.vcpValue)) continue;
    seen.add(inp.vcpValue);
    deduped.push(inp);
  }
  return deduped;
}

function deriveBridgeTelemetry(state: MonitorStatePayload | null) {
  const modules = state?.config.modules;
  const kvmModuleEnabled =
    modules?.kvm !== false &&
    modules?.kvmProvider !== "hardware-usb" &&
    modules?.kvmProvider !== "none";
  const audioModuleEnabled =
    modules?.audio !== false && modules?.audioProvider !== "none";
  const audioDirShort =
    state?.audio?.direction === "mac-to-win"
      ? "Mac → Win"
      : state?.audio?.direction === "win-to-mac"
        ? "Win → Mac"
        : null;

  const kvmRunning = Boolean(state?.kvm?.serverRunning);
  const kvmLive = Boolean(kvmRunning && state?.kvm?.windowsClientConnected);
  const gl = state?.kvm?.gameLock;
  const activeScreen = gl?.activeScreen?.trim().toLowerCase();
  const winScreen = state?.config.split?.windowsScreenName?.trim().toLowerCase();
  const macScreen = state?.config.split?.macScreenName?.trim().toLowerCase();
  const cursorActiveHost: "mac" | "windows" | null = !kvmRunning
    ? null
    : kvmLive &&
        ((activeScreen && winScreen && activeScreen === winScreen) ||
          (winScreen && gl?.lockedScreen?.trim().toLowerCase() === winScreen))
      ? "windows"
      : activeScreen && macScreen && activeScreen === macScreen
        ? "mac"
        : "mac";

  return {
    kvmModuleEnabled,
    kvmRunning,
    kvmLive,
    cursorActiveHost,
    cursorLocked: Boolean(kvmRunning && gl?.locked),
    audioModuleEnabled,
    audioActive: Boolean(state?.audio?.active),
    audioLive: state?.audio?.state === "streaming",
    audioDirShort,
  };
}

const PLACEHOLDER_DISPLAY_RE =
  /^(spdisplays_.*|display standby|primary host offline|external display(\s+\d+)?|generic pnp monitor|edid missing(\s*\(.*\))?|connected display|display\s+\d+|unknown)$/i;

/** Returns true when a display name is an offline/standby/generic placeholder rather than a hardware model. */
export function isPlaceholderDisplayName(rawName?: string): boolean {
  const trimmed = rawName?.trim() ?? "";
  return !trimmed || PLACEHOLDER_DISPLAY_RE.test(trimmed);
}

/** Prefers real detected display names, falling back to configured monitor name during standby/offline states. */
export function resolveDisplayLabel(detected?: string, configured?: string, fallback = ""): string {
  const cleanDetected = detected?.trim() ?? "";
  if (cleanDetected && !isPlaceholderDisplayName(cleanDetected)) return cleanDetected;
  const cleanConfigured = configured?.trim() ?? "";
  return cleanConfigured || fallback;
}

function derivePanelTelemetry(state: MonitorStatePayload | null, isWin: boolean) {
  const hz = state?.display?.refreshHz ? `${Math.round(state.display.refreshHz)} Hz` : null;
  const pbpW =
    state?.matchedProfile?.profile?.pbpHalfWidth ??
    (state?.display?.pixelWidth ? Math.round(state.display.pixelWidth / 2) : 2560);
  const pbpH = state?.display?.pixelHeight ?? 1440;
  const colorTempCode = state?.ddc?.values?.["0x14"]?.current;
  const resolvedName = resolveDisplayLabel(
    state?.display?.name,
    state?.config.monitorName,
    "Universal Display"
  );

  return {
    hz,
    resDisplay: state?.display?.resolution ?? "Standby",
    splitResWide: `${pbpW} × ${pbpH}`,
    splitResCompact: `${pbpW}×${pbpH}`,
    ddcViaRelay: state?.ddc?.via === "windows-relay",
    asleep: Boolean(state?.display?.asleep && !isWin),
    edidMissing: Boolean(state?.display?.edidMissing && !isWin),
    ghostRisk: Boolean(state?.display?.ghostExtendedRisk && !isWin),
    colorTempCode,
    colorTempLabel: COLOR_TEMP_MODES.find((c) => c.value === colorTempCode)?.label ?? null,
    modelStamp: resolvedName
      .replace(/^Philips Brilliance\s+/i, "Philips ")
      .trim(),
    aspectRatio:
      state?.matchedProfile?.profile?.aspectRatio || state?.display?.aspectRatio || "32:9",
  };
}

export function deriveStageTelemetry(state: MonitorStatePayload | null): StageTelemetry {
  const activeMode: ActiveMode =
    state?.activeMode ??
    (state?.usbHub && !state.usbHub.hubAttachedToMac ? "windows" : "mac");
  const isWin = activeMode === "windows";
  const macInputVcp = state?.config.modes.mac.inputVcp;
  const winInputVcp = state?.config.modes.windows.inputVcp;
  const macInputEntry = state?.config.inputs.find((i) => i.vcpValue === macInputVcp);
  const winInputEntry = state?.config.inputs.find((i) => i.vcpValue === winInputVcp);

  return {
    activeMode,
    isSplit: activeMode === "split",
    isWin,
    layout: state?.config.split?.layout ?? "mac-left",
    macLabel: state?.config.modes.mac.label ?? "Primary Host",
    winLabel: state?.config.modes.windows.label ?? "Peer Host",
    macPortLabel: formatShortPort(macInputEntry?.portLabel ?? "DP"),
    winPortLabel: formatShortPort(winInputEntry?.portLabel ?? "HDMI 1"),
    macInputVcp,
    winInputVcp,
    activeInputVal: state?.ddc?.values?.["0x60"]?.current ?? null,
    hubOnMac: state?.usbHub?.hubAttachedToMac ?? true,
    peripheralCount: state?.usbHub?.peripherals?.length ?? 0,
    ...deriveBridgeTelemetry(state),
    ...derivePanelTelemetry(state, isWin),
  };
}
