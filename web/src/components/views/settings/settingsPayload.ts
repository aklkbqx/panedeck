import type { AudioProvider, KvmProvider, PublicMonitorConfig, SplitLayout } from "../../../lib/api";

export interface SettingsDraftValues {
  macLabel: string;
  macInput: string;
  macBounce: string;
  macUsbVcp: string;
  macUsbVal: string;
  macBright: string;
  macSmart: string;
  macColor: string;
  winLabel: string;
  winInput: string;
  winBounce: string;
  winUsbVcp: string;
  winUsbVal: string;
  winBright: string;
  winSmart: string;
  winColor: string;
  splitLayout: SplitLayout;
  autoWatchPbp: boolean;
  autoManageDeskflow: boolean;
  autoStartDeskflowOnSplit: boolean;
  swapCmdCtrl: boolean;
  autoManageAudio: boolean;
  audioOnWindowsMode: boolean;
  restoreMonitorAudioOnOff: boolean;
  pbpOnVcp: string;
  pbpOnValue: string;
  pbpOffVcp: string;
  pbpOffValue: string;
  pbpSwapVcp: string;
  pbpSwapValue: string;
  peerEnabled: boolean;
  peerUrl: string;
  peerToken: string;
  primaryRelayEnabled: boolean;
  primaryRelayUrl: string;
  primaryRelayToken: string;
  modPbp: boolean;
  modKvm: boolean;
  kvmProvider: KvmProvider;
  modAudio: boolean;
  audioProvider: AudioProvider;
}

function optNum(s: string): number | null {
  const trimmed = s.trim();
  if (!trimmed) return null;
  const n = Number.parseInt(trimmed, trimmed.toLowerCase().startsWith("0x") ? 16 : 10);
  return Number.isInteger(n) ? n : null;
}

export function buildSettingsPutPayload(config: PublicMonitorConfig, d: SettingsDraftValues) {
  return {
    modules: {
      pbp: d.modPbp,
      kvm: d.modKvm,
      kvmProvider: d.kvmProvider,
      audio: d.modAudio,
      audioProvider: d.audioProvider,
      peerRelay: d.peerEnabled,
    },
    modes: {
      mac: {
        ...config.modes.mac,
        label: d.macLabel.trim() || config.modes.mac.label,
        inputVcp: Number(d.macInput),
        usbBounceInputVcp: optNum(d.macBounce),
        usbVcp: d.macUsbVcp.trim(),
        usbValue: optNum(d.macUsbVal),
        brightness: optNum(d.macBright),
        smartImage: optNum(d.macSmart),
        colorTemp: optNum(d.macColor),
      },
      windows: {
        ...config.modes.windows,
        label: d.winLabel.trim() || config.modes.windows.label,
        inputVcp: Number(d.winInput),
        usbBounceInputVcp: optNum(d.winBounce),
        usbVcp: d.winUsbVcp.trim(),
        usbValue: optNum(d.winUsbVal),
        brightness: optNum(d.winBright),
        smartImage: optNum(d.winSmart),
        colorTemp: optNum(d.winColor),
      },
    },
    split: {
      ...config.split,
      layout: d.splitLayout,
      autoWatchPbp: d.autoWatchPbp,
      autoManageDeskflow: d.autoManageDeskflow,
      autoStartDeskflowOnSplit: d.autoStartDeskflowOnSplit,
      swapCmdCtrlOnWindows: d.swapCmdCtrl,
      pbpOnVcp: d.pbpOnVcp.trim(),
      pbpOnValue: optNum(d.pbpOnValue),
      pbpOffVcp: d.pbpOffVcp.trim(),
      pbpOffValue: optNum(d.pbpOffValue),
      pbpSwapVcp: d.pbpSwapVcp.trim(),
      pbpSwapValue: optNum(d.pbpSwapValue),
    },
    audio: {
      ...config.audio,
      autoManageWithMode: d.autoManageAudio,
      audioOnWindowsMode: d.audioOnWindowsMode,
      restoreMonitorAudioOnOff: d.restoreMonitorAudioOnOff,
    },
    peerRelay: {
      enabled: d.peerEnabled,
      windowsUrl: d.peerUrl.trim(),
      ...(d.peerToken.trim() ? { token: d.peerToken.trim() } : {}),
    },
    primaryRelay: {
      enabled: d.primaryRelayEnabled,
      url: d.primaryRelayUrl.trim(),
      ...(d.primaryRelayToken.trim() ? { token: d.primaryRelayToken.trim() } : {}),
    },
  };
}
