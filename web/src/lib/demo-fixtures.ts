import type { MonitorProfile, PublicMonitorConfig } from "./api";

export const HARD_BLOCKED_VCP = new Set([0x04, 0x05, 0x06, 0x08, 0x0a, 0xb0]);

export const SAFE_INSPECTOR_CODES = [
  "0x10",
  "0x12",
  "0x14",
  "0x60",
  "0x62",
  "0x8D",
  "0xA5",
  "0xD6",
  "0xDC",
  "0xE0",
  "0xE1",
  "0xE2",
  "0xE3",
  "0xE4",
  "0xE5",
  "0xE6",
  "0xE7",
  "0xE8",
  "0xE9",
  "0xEB",
  "0xF0",
  "0xF1",
  "0xF4",
  "0xF5",
  "0xF6",
] as const;

export const PHILIPS_PROFILE: MonitorProfile = {
  schemaVersion: 1,
  license: "CC0-1.0",
  id: "philips-499p9h",
  verified: true,
  displayName: 'Philips Brilliance 499P9H (49" 32:9)',
  vendor: "Philips",
  edidPnp: "PHL",
  edidProductCodes: ["0xC16F", "0xC170"],
  modelMatchers: ["499P9", "PHL 499P9"],
  aspectRatio: "32:9",
  nativeWidth: 5120,
  nativeHeight: 1440,
  transports: ["ddc-native", "software-gamma"],
  luminanceVcp: "0x10",
  contrastVcp: "0x12",
  speakerVcp: "0x62",
  muteVcp: "0x8D",
  pbpVcp: "0xA5",
  pbpOnValue: 512,
  pbpOffValue: 0,
  pbpReadbackActiveMin: 1,
  pbpHalfWidth: 2560,
  pbpSwapVcp: "0xF6",
  pbpSwapValue: 1,
  usbBounceInputVcp: 0x10,
  cmdDelayMs: 65,
  wakeDelayMs: 1400,
  inputs: [
    { id: "dp", label: "DisplayPort", vcp: "0x60", value: 15, hex: "0x0F" },
    { id: "usbc", label: "USB-C", vcp: "0x60", value: 16, hex: "0x10" },
    { id: "hdmi1", label: "HDMI 1", vcp: "0x60", value: 17, hex: "0x11" },
    { id: "hdmi2", label: "HDMI 2", vcp: "0x60", value: 18, hex: "0x12" },
  ],
  notes: "In-browser simulated monitor running via DemoTransport (zero real hardware writes).",
};

export const GENERIC_PROFILE: MonitorProfile = {
  ...PHILIPS_PROFILE,
  id: "generic-mccs",
  displayName: "Universal VESA MCCS v2.2a Baseline",
  vendor: "Generic",
  edidPnp: "ANY",
  edidProductCodes: [],
  modelMatchers: [],
  aspectRatio: "16:9",
  nativeWidth: 3840,
  nativeHeight: 2160,
  pbpVcp: "",
  pbpOnValue: null,
  pbpOffValue: null,
  pbpHalfWidth: null,
  pbpSwapVcp: "",
  pbpSwapValue: null,
  usbBounceInputVcp: null,
  notes: "Universal VESA MCCS v2.2a baseline profile.",
};

export interface DemoRegBank {
  [hex: string]: { code: number; current: number; max: number; type: number };
}

export function createInitialDemoRegisters(): Record<number, DemoRegBank> {
  return {
    0: {
      "0x10": { code: 0x10, current: 70, max: 100, type: 0 },
      "0x12": { code: 0x12, current: 50, max: 100, type: 0 },
      "0x14": { code: 0x14, current: 5, max: 11, type: 0 },
      "0x60": { code: 0x60, current: 15, max: 255, type: 0 },
      "0x62": { code: 0x62, current: 45, max: 100, type: 0 },
      "0x8D": { code: 0x8d, current: 2, max: 2, type: 0 },
      "0xA5": { code: 0xa5, current: 0, max: 65535, type: 0 },
      "0xDC": { code: 0xdc, current: 0, max: 16, type: 0 },
      "0xF6": { code: 0xf6, current: 0, max: 1, type: 0 },
    },
    1: {
      "0x10": { code: 0x10, current: 55, max: 100, type: 0 },
      "0x12": { code: 0x12, current: 50, max: 100, type: 0 },
      "0x14": { code: 0x14, current: 5, max: 11, type: 0 },
      "0x60": { code: 0x60, current: 15, max: 255, type: 0 },
      "0x62": { code: 0x62, current: 35, max: 100, type: 0 },
      "0x8D": { code: 0x8d, current: 2, max: 2, type: 0 },
    },
  };
}

const DEMO_MODES: PublicMonitorConfig["modes"] = {
  mac: {
    id: "mac",
    label: "Primary Full",
    subtitle: "DisplayPort · Fullscreen",
    inputVcp: 15,
    usbBounceInputVcp: 16,
    usbVcp: "",
    usbValue: null,
    brightness: null,
    contrast: null,
    smartImage: null,
    colorTemp: null,
  },
  windows: {
    id: "windows",
    label: "Peer Full",
    subtitle: "HDMI 1 · Fullscreen",
    inputVcp: 17,
    usbBounceInputVcp: 16,
    usbVcp: "",
    usbValue: null,
    brightness: null,
    contrast: null,
    smartImage: null,
    colorTemp: null,
  },
};

const DEMO_SPLIT: PublicMonitorConfig["split"] = {
  label: "Split PBP",
  subtitle: "Primary Left · Peer Right + LAN KVM",
  layout: "mac-left",
  pbpOnVcp: "0xA5",
  pbpOnValue: 512,
  pbpOffVcp: "0xA5",
  pbpOffValue: 0,
  pbpSwapVcp: "0xF6",
  pbpSwapValue: 1,
  autoWatchPbp: true,
  autoManageDeskflow: true,
  autoStartDeskflowOnSplit: false,
  autoGameLock: true,
  swapCmdCtrlOnWindows: true,
  macScreenName: "primary-host",
  windowsScreenName: "peer-host",
  deskflowPort: 24800,
  windowsHost: "192.0.2.25",
  launchAgentLabel: "org.deskflow.server",
};

const DEMO_INPUTS: PublicMonitorConfig["inputs"] = [
  { id: "dp", vcpValue: 15, hex: "0x0F", portLabel: "DisplayPort", deviceName: "Primary Host" },
  { id: "usbc", vcpValue: 16, hex: "0x10", portLabel: "USB-C", deviceName: "USB-C / Hub" },
  { id: "hdmi1", vcpValue: 17, hex: "0x11", portLabel: "HDMI 1", deviceName: "Peer Host" },
  { id: "hdmi2", vcpValue: 18, hex: "0x12", portLabel: "HDMI 2", deviceName: "HDMI 2" },
];

const DEMO_PRESETS: PublicMonitorConfig["presets"] = [
  {
    id: "work-day",
    name: "Daylight Work",
    badge: "70% · 50%",
    actions: [
      { vcp: "0x10", value: 70 },
      { vcp: "0x12", value: 50 },
    ],
  },
  {
    id: "work-night",
    name: "Late Night",
    badge: "25% · 45%",
    actions: [
      { vcp: "0x10", value: 25 },
      { vcp: "0x12", value: 45 },
    ],
  },
];

const DEMO_MODULES: PublicMonitorConfig["modules"] = {
  pbp: true,
  kvm: true,
  kvmProvider: "deskflow",
  audio: true,
  audioProvider: "native-os",
  peerRelay: false,
  wol: true,
  remote: true,
  remoteProvider: "apollo-webrtc",
};

function createDemoDisplays(): PublicMonitorConfig["displays"] {
  return [
    {
      id: "sim-phl-0",
      name: "PHL 499P9",
      profileId: "philips-499p9h",
      preferSoftwareDimming: false,
      serviceIndex: 0,
    },
    {
      id: "sim-del-1",
      name: "DELL U2723QE",
      profileId: "generic-mccs",
      preferSoftwareDimming: false,
      serviceIndex: 1,
    },
  ];
}

function createDemoHosts(): PublicMonitorConfig["hosts"] {
  return [
    {
      id: "primary",
      label: "Primary Host",
      os: "macos",
      role: "primary",
      inputVcp: 15,
      ip: "192.168.1.10",
      peerUrl: "http://192.168.1.10:3850",
      wolMac: "AA:BB:CC:DD:EE:01",
      broadcastIp: "192.168.1.255",
      wolPort: 9,
      wakeProbePorts: [3850, 47984, 5900],
      powerCapabilities: ["wol", "lock", "sleep", "reboot", "touchpad", "remote"],
      remote: {
        enabled: true,
        provider: "sunshine-webrtc",
        port: 47984,
        virtualDisplay: false,
        dimPhysicalMonitor: false,
        preferredCodec: "hevc",
        maxFps: 60,
        audioEnabled: true,
      },
    },
    {
      id: "peer",
      label: "Peer Workstation",
      os: "windows",
      role: "peer",
      inputVcp: 17,
      ip: "192.168.1.25",
      peerUrl: "http://192.168.1.25:3850",
      wolMac: "AA:BB:CC:DD:EE:02",
      broadcastIp: "192.168.1.255",
      wolPort: 9,
      wakeProbePorts: [3850, 47984, 3389],
      powerCapabilities: ["wol", "lock", "sleep", "reboot", "shutdown", "touchpad", "remote"],
      remote: {
        enabled: true,
        provider: "apollo-webrtc",
        port: 47984,
        virtualDisplay: true,
        dimPhysicalMonitor: false,
        preferredCodec: "hevc",
        maxFps: 60,
        audioEnabled: true,
      },
    },
  ];
}

function createDemoScenes(): PublicMonitorConfig["scenes"] {
  return [
    {
      id: "mac",
      label: "Primary Full",
      subtitle: "DisplayPort 32:9",
      kind: "single-host",
      primaryHostId: "primary",
      pbpEnabled: false,
    },
    {
      id: "split",
      label: "Split PBP",
      subtitle: "50:50 Dual Host + KVM",
      kind: "split-pbp",
      primaryHostId: "primary",
      secondaryHostId: "peer",
      pbpEnabled: true,
    },
    {
      id: "windows",
      label: "Peer Full",
      subtitle: "HDMI 1 Workstation",
      kind: "single-host",
      primaryHostId: "peer",
      pbpEnabled: false,
    },
  ];
}

function createDemoAudioConfig(outputDevice: string): PublicMonitorConfig["audio"] {
  return {
    autoManageWithMode: true,
    audioOnWindowsMode: true,
    restoreMonitorAudioOnOff: true,
    windowsSshAlias: "peer",
    windowsHost: "192.0.2.25",
    serverPort: 10999,
    macUdpPort: 10997,
    windowsUdpPort: 10996,
    outputDevice,
    serverLabel: "dev.panedeck.aooserver",
    receiverLabel: "dev.panedeck.audio-receiver",
    windowsTaskName: "PaneDeck-Audio-Sender",
  };
}

export function createInitialDemoConfig(outputDevice: string): PublicMonitorConfig {
  return {
    schemaVersion: 2,
    monitorName: "PHL 499P9 (Browser Demo)",
    publicHost: "https://panedeck.aklkbqx.com",
    securityTier: "localhost",
    profileId: "philips-499p9h",
    setupCompleted: true,
    authAccess: { autoUnlockLocalhost: true, autoUnlockLan: false },
    modules: { ...DEMO_MODULES },
    usbHubBinding: { vidPid: "0424:2734", label: "Monitor USB 3.2 Hub (Sim)" },
    displays: createDemoDisplays(),
    hosts: createDemoHosts(),
    scenes: createDemoScenes(),
    modes: { mac: { ...DEMO_MODES.mac }, windows: { ...DEMO_MODES.windows } },
    split: { ...DEMO_SPLIT },
    audio: createDemoAudioConfig(outputDevice),
    peerRelay: { enabled: false, windowsUrl: "", hasToken: false },
    primaryRelay: { enabled: false, url: "", hasToken: false },
    inputs: DEMO_INPUTS.map((i) => ({ ...i })),
    usbControls: [],
    presets: DEMO_PRESETS.map((p) => ({ ...p, actions: p.actions.map((a) => ({ ...a })) })),
  };
}
