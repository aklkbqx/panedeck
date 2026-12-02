import {
  DANGEROUS_VCP_CODES,
  parseIntStrict,
  readDefaultConfig,
  toHexByte,
  type MonitorConfig,
} from "./config";
import type { MonitorProfile } from "./profiles";

export const SAFE_PICTURE_DEFAULTS = {
  brightness: 70,
  contrast: 50,
  volume: 50,
  mute: 2,
  smartImage: 0x00,
  colorTemp: 0x05,
} as const;

export interface PictureResetStep {
  code: string;
  value: number;
  required: boolean;
}

/**
 * Safe MCCS picture/sound reset sequence. Strictly excludes factory-reset
 * codes (0x04-0x0A, 0xB0) so monitor NVRAM/OSD settings cannot be wiped.
 */
export function buildSafePictureResetSteps(): PictureResetStep[] {
  const raw: PictureResetStep[] = [
    { code: "0x10", value: SAFE_PICTURE_DEFAULTS.brightness, required: true },
    { code: "0x12", value: SAFE_PICTURE_DEFAULTS.contrast, required: true },
    { code: "0x62", value: SAFE_PICTURE_DEFAULTS.volume, required: false },
    { code: "0x8D", value: SAFE_PICTURE_DEFAULTS.mute, required: false },
    { code: "0xDC", value: SAFE_PICTURE_DEFAULTS.smartImage, required: false },
    { code: "0x14", value: SAFE_PICTURE_DEFAULTS.colorTemp, required: false },
  ];
  return raw.filter((step) => {
    const code = parseIntStrict(step.code, 0, 255);
    return code !== null && !DANGEROUS_VCP_CODES.has(code);
  });
}

function pickPrimaryInput(profile: MonitorProfile | null | undefined, fallback: number): number {
  if (!profile?.inputs.length) return fallback;
  const bounceVcp = typeof profile.usbBounceInputVcp === "number" ? profile.usbBounceInputVcp : null;
  const preferred =
    profile.inputs.find((i) => i.id === "dp" && i.value !== bounceVcp) ??
    profile.inputs.find((i) => i.id === "dp") ??
    profile.inputs.find((i) => (i.id === "usbc" || i.id === "tb4" || i.id === "tb") && i.value !== bounceVcp) ??
    profile.inputs.find((i) => i.id === "usbc" || i.id === "tb4" || i.id === "tb") ??
    profile.inputs[0];
  return preferred ? preferred.value : fallback;
}

function pickPeerInput(
  profile: MonitorProfile | null | undefined,
  primaryInput: number,
  fallback: number
): number {
  if (!profile?.inputs.length) return fallback;
  const preferred =
    profile.inputs.find((i) => i.id === "hdmi1" && i.value !== primaryInput) ??
    profile.inputs.find((i) => i.value !== primaryInput);
  return preferred ? preferred.value : fallback;
}

/**
 * Builds a non-destructive MonitorConfig patch resetting display, mode, split PBP,
 * inputs, and presets back to the matched profile or config.default.json while
 * preserving security tier, passkeys/auth access, and peer relay credentials.
 */
export function buildDisplayConfigResetPatch(
  cur: MonitorConfig,
  profile?: MonitorProfile | null,
  opts: { scope?: "display" | "all" } = {}
): Partial<MonitorConfig> {
  const def = readDefaultConfig();
  const profileId = profile?.id || cur.profileId || def.profileId;
  const monitorName = profile?.displayName || def.monitorName;
  const primaryInput = pickPrimaryInput(profile, def.modes.mac.inputVcp);
  const peerInput = pickPeerInput(profile, primaryInput, def.modes.windows.inputVcp);
  const primaryInputEntry = profile?.inputs.find((i) => i.value === primaryInput);
  const peerInputEntry = profile?.inputs.find((i) => i.value === peerInput);
  const usbBounce =
    typeof profile?.usbBounceInputVcp === "number" ? profile.usbBounceInputVcp : null;

  const hasVerifiedPbp = Boolean(profile?.verified && profile.pbpVcp);
  const nextInputs = profile?.inputs.length
    ? profile.inputs.map((inp) => ({
        id: inp.id,
        vcpValue: inp.value,
        hex: toHexByte(inp.value),
        portLabel: inp.label,
        deviceName: inp.label,
      }))
    : def.inputs;

  const nextSplit = {
    ...cur.split,
    label: def.split.label,
    subtitle: def.split.subtitle,
    layout: "mac-left" as const,
    pbpOnVcp: hasVerifiedPbp ? profile!.pbpVcp : def.split.pbpOnVcp,
    pbpOnValue: hasVerifiedPbp ? profile!.pbpOnValue : def.split.pbpOnValue,
    pbpOffVcp: hasVerifiedPbp ? profile!.pbpVcp : def.split.pbpOffVcp,
    pbpOffValue: hasVerifiedPbp ? profile!.pbpOffValue : def.split.pbpOffValue,
    pbpSwapVcp: hasVerifiedPbp ? profile!.pbpSwapVcp : def.split.pbpSwapVcp,
    pbpSwapValue: hasVerifiedPbp ? profile!.pbpSwapValue : def.split.pbpSwapValue,
    autoWatchPbp: def.split.autoWatchPbp,
    autoManageDeskflow: def.split.autoManageDeskflow,
    autoStartDeskflowOnSplit: def.split.autoStartDeskflowOnSplit,
    swapCmdCtrlOnWindows: def.split.swapCmdCtrlOnWindows,
  };

  const nextModes = {
    mac: {
      ...def.modes.mac,
      id: "mac" as const,
      subtitle: primaryInputEntry ? `${primaryInputEntry.label} · Fullscreen` : def.modes.mac.subtitle,
      inputVcp: primaryInput,
      usbBounceInputVcp: usbBounce,
      usbVcp: "",
      usbValue: null,
      brightness: null,
      contrast: null,
      smartImage: null,
      colorTemp: null,
    },
    windows: {
      ...def.modes.windows,
      id: "windows" as const,
      subtitle: peerInputEntry ? `${peerInputEntry.label} · Fullscreen` : def.modes.windows.subtitle,
      inputVcp: peerInput,
      usbBounceInputVcp: null,
      usbVcp: "",
      usbValue: null,
      brightness: null,
      contrast: null,
      smartImage: null,
      colorTemp: null,
    },
  };

  const patch: Partial<MonitorConfig> = {
    monitorName,
    profileId,
    displays: [
      {
        id: cur.displays[0]?.id || "primary-display",
        ...(cur.displays[0]?.fingerprint ? { fingerprint: cur.displays[0].fingerprint } : {}),
        name: monitorName,
        profileId,
        preferSoftwareDimming: false,
        serviceIndex: cur.displays[0]?.serviceIndex ?? 0,
      },
    ],
    usbHubBinding: { vidPid: "" },
    modes: nextModes,
    split: nextSplit,
    inputs: nextInputs,
    usbControls: [],
    presets: def.presets,
  };

  if (opts.scope === "all") {
    patch.modules = {
      ...def.modules,
      peerRelay: cur.modules.peerRelay,
    };
    patch.audio = {
      ...cur.audio,
      autoManageWithMode: def.audio.autoManageWithMode,
      audioOnWindowsMode: def.audio.audioOnWindowsMode,
      restoreMonitorAudioOnOff: def.audio.restoreMonitorAudioOnOff,
      outputDevice: def.audio.outputDevice,
    };
  }

  return patch;
}
