import type { InputEntry, PresetEntry } from "../lib/api";
import type { ConfirmModalOptions } from "../state";
import type { ConsoleActionDeps } from "./console-action-deps";

export function isStandbyPreset(preset: PresetEntry): boolean {
  return preset.actions.some((a) => a.vcp.trim().toUpperCase() === "0XD6" && a.value >= 2);
}

export function buildSwitchModeConfirm(
  d: ConsoleActionDeps,
  modeId: "mac" | "split" | "windows"
): ConfirmModalOptions {
  const cfg = d.state?.config;
  const label =
    modeId === "mac"
      ? cfg?.modes.mac.label || "Mac mini"
      : modeId === "windows"
        ? cfg?.modes.windows.label || "Windows PC"
        : cfg?.split.label || "Split PBP";
  const detail =
    modeId === "mac"
      ? cfg?.modes.mac.subtitle
      : modeId === "windows"
        ? cfg?.modes.windows.subtitle
        : cfg?.split.subtitle;
  return {
    tone: "warning",
    title: d.t("confirm.switchModeTitle", { mode: label }),
    description: d.t("confirm.switchModeDesc", { mode: label }),
    targetLabel: label,
    detail: detail || undefined,
    confirmLabel: d.t("confirm.switchModeBtn"),
  };
}

export function buildSwitchInputConfirm(d: ConsoleActionDeps, inp: InputEntry): ConfirmModalOptions {
  const label = inp.deviceName || inp.portLabel;
  return {
    tone: "warning",
    title: d.t("confirm.switchInputTitle", { port: inp.portLabel }),
    description: d.t("confirm.switchInputDesc", { target: label }),
    targetLabel: `${inp.portLabel} · ${label}`,
    detail: `VCP 0x60 = ${inp.hex}`,
    confirmLabel: d.t("confirm.switchInputBtn"),
  };
}

export function buildRouteUsbConfirm(
  d: ConsoleActionDeps,
  target: "mac" | "windows"
): ConfirmModalOptions {
  const cfg = d.state?.config;
  const label =
    target === "mac" ? cfg?.modes.mac.label || "Mac mini" : cfg?.modes.windows.label || "Windows PC";
  return {
    tone: "warning",
    title: d.t("confirm.routeUsbTitle", { target: label }),
    description: d.t("confirm.routeUsbDesc", { target: label }),
    targetLabel: label,
    confirmLabel: d.t("confirm.routeUsbBtn"),
  };
}

export function buildToggleDeskflowConfirm(d: ConsoleActionDeps): ConfirmModalOptions {
  const running = Boolean(d.state?.kvm.serverRunning);
  return {
    tone: running ? "warning" : "primary",
    title: d.t(running ? "confirm.toggleKvmStopTitle" : "confirm.toggleKvmStartTitle"),
    description: d.t(running ? "confirm.toggleKvmStopDesc" : "confirm.toggleKvmStartDesc"),
    confirmLabel: d.t(running ? "confirm.toggleKvmStopBtn" : "confirm.toggleKvmStartBtn"),
  };
}

export function buildToggleAudioConfirm(d: ConsoleActionDeps): ConfirmModalOptions {
  const active = Boolean(d.state?.audio.active);
  return {
    tone: active ? "warning" : "primary",
    title: d.t(active ? "confirm.toggleAudioStopTitle" : "confirm.toggleAudioStartTitle"),
    description: d.t(active ? "confirm.toggleAudioStopDesc" : "confirm.toggleAudioStartDesc"),
    confirmLabel: d.t(active ? "confirm.toggleAudioStopBtn" : "confirm.toggleAudioStartBtn"),
  };
}

export function buildPresetConfirm(d: ConsoleActionDeps, preset: PresetEntry): ConfirmModalOptions {
  if (isStandbyPreset(preset)) {
    return {
      tone: "warning",
      title: d.t("confirm.standbyPresetTitle"),
      description: d.t("confirm.standbyPresetDesc"),
      targetLabel: preset.name,
      detail: "VCP 0xD6 · DPMS Standby",
      confirmLabel: d.t("confirm.standbyPresetBtn"),
    };
  }
  return {
    tone: "primary",
    title: d.t("confirm.runPresetTitle", { name: preset.name }),
    description: d.t("confirm.runPresetDesc"),
    targetLabel: preset.name,
    detail: preset.badge || undefined,
    confirmLabel: d.t("confirm.runPresetBtn"),
  };
}

export function buildWakeHostConfirm(d: ConsoleActionDeps, hostId: string): ConfirmModalOptions {
  const host = d.state?.config.hosts?.find((h) => h.id === hostId);
  const label = host?.label || hostId;
  return {
    tone: "primary",
    title: d.t("confirm.wakeHostTitle", { host: label }),
    description: d.t("confirm.wakeHostDesc"),
    targetLabel: label,
    detail: host?.wolMac || host?.ip || undefined,
    confirmLabel: d.t("confirm.wakeHostBtn"),
  };
}

export function buildSimpleActionConfirm(
  d: ConsoleActionDeps,
  kind: "logout" | "swapLayout" | "repairSplitSources" | "fixMirror" | "toggleMute" | "wakeWindows"
): ConfirmModalOptions {
  if (kind === "wakeWindows") {
    const peerLabel = d.state?.config.modes.windows.label || "Windows PC";
    return {
      tone: "primary",
      title: d.t("confirm.wakeHostTitle", { host: peerLabel }),
      description: d.t("confirm.wakeHostDesc"),
      targetLabel: peerLabel,
      confirmLabel: d.t("confirm.wakeHostBtn"),
    };
  }
  return {
    tone: "warning",
    title: d.t(`confirm.${kind}Title`),
    description: d.t(`confirm.${kind}Desc`),
    confirmLabel: d.t(`confirm.${kind}Btn`),
  };
}

export function buildSelectAudioConfirm(d: ConsoleActionDeps, deviceName: string): ConfirmModalOptions {
  return {
    tone: "primary",
    title: d.t("confirm.selectAudioOutputTitle"),
    description: d.t("confirm.selectAudioOutputDesc"),
    targetLabel: deviceName,
    confirmLabel: d.t("confirm.selectAudioOutputBtn"),
  };
}

export function buildSendVcpConfirm(
  d: ConsoleActionDeps,
  code: string,
  value: number,
  label: string
): ConfirmModalOptions {
  return {
    tone: "primary",
    title: d.t("confirm.sendVcpTitle", { label }),
    description: d.t("confirm.sendVcpDesc"),
    targetLabel: label,
    detail: `VCP ${code} = ${value}`,
    confirmLabel: d.t("confirm.sendVcpBtn"),
  };
}
