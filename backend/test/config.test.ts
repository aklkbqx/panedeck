import { describe, expect, test } from "bun:test";
import { rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_WINDOWS_TOOLS_DIR,
  createConfigStore,
  defaultAudioConfig,
  defaultSplitConfig,
  isPrivateLanHost,
  migrateConfigV1ToV2,
  resolveUserConfigPath,
  sanitizeAudio,
  sanitizeHosts,
  sanitizeInputs,
  sanitizeMacAddress,
  sanitizeModules,
  sanitizePresets,
  sanitizeSplit,
  sanitizeUsbControls,
  sanitizeVidPid,
  sanitizeWindowsToolsDir,
  defaultModulesConfig,
} from "../src/config";

describe("PaneDeck windowsToolsDir sanitization", () => {
  test("accepts valid Windows directory paths and trims trailing backslashes", () => {
    expect(sanitizeWindowsToolsDir("C:\\Tools\\panedeck")).toBe("C:\\Tools\\panedeck");
    expect(sanitizeWindowsToolsDir("D:\\Apps\\custom-tools\\")).toBe("D:\\Apps\\custom-tools");
  });

  test("rejects shell metacharacters, spaces, or non-Windows paths", () => {
    expect(sanitizeWindowsToolsDir("C:\\Tools\\x; calc.exe")).toBe(DEFAULT_WINDOWS_TOOLS_DIR);
    expect(sanitizeWindowsToolsDir("C:\\Tools\\$(whoami)")).toBe(DEFAULT_WINDOWS_TOOLS_DIR);
    expect(sanitizeWindowsToolsDir("/etc/passwd")).toBe(DEFAULT_WINDOWS_TOOLS_DIR);
    expect(sanitizeWindowsToolsDir("")).toBe(DEFAULT_WINDOWS_TOOLS_DIR);
  });

  test("preserves valid custom toolsDir through sanitizeAudio and sanitizeSplit", () => {
    const audio = sanitizeAudio({ windowsToolsDir: "D:\\Ops\\scripts" }, defaultAudioConfig());
    const split = sanitizeSplit({ windowsToolsDir: "D:\\Ops\\scripts" }, defaultSplitConfig());
    expect(audio.windowsToolsDir).toBe("D:\\Ops\\scripts");
    expect(split.windowsToolsDir).toBe("D:\\Ops\\scripts");
  });
});

describe("Config v2 schema, sanitizers & v1 auto-migration", () => {
  test("losslessly upgrades v1 config into schemaVersion 2 with inferred modules, displays, hosts & scenes", () => {
    const upgraded = migrateConfigV1ToV2({
      monitorName: "Studio Monitor 32",
      profileId: "dell-u4025qw",
      modes: {
        mac: { id: "mac", label: "Workstation", subtitle: "DP", inputVcp: 15, usbBounceInputVcp: 16 },
        windows: { id: "windows", label: "Linux Box", subtitle: "HDMI", inputVcp: 17, usbVcp: "0xE7", usbValue: 2 },
      },
      split: {
        ...defaultSplitConfig(),
        layout: "mac-right",
        pbpOnVcp: "0xE9",
        pbpOnValue: 2,
        windowsHost: "192.168.50.25",
      },
      peerRelay: { enabled: true, windowsUrl: "http://192.168.50.25:3850", token: "abc" },
    });

    expect(upgraded.schemaVersion).toBe(2);
    expect(upgraded.modules.pbp).toBe(true);
    expect(upgraded.modules.kvm).toBe(true);
    expect(upgraded.modules.peerRelay).toBe(true);
    expect(upgraded.displays[0]?.profileId).toBe("dell-u4025qw");
    expect(upgraded.hosts.length).toBe(2);
    expect(upgraded.hosts[0]?.label).toBe("Workstation");
    expect(upgraded.hosts[1]?.peerUrl).toBe("http://192.168.50.25:3850");
    expect(upgraded.scenes.some((s) => s.kind === "split-pbp")).toBe(true);
  });

  test("validates VID:PID, MAC addresses, modules, SSRF peerUrl & dangerous VCP codes on hosts", () => {
    expect(sanitizeVidPid("046D:C52B")).toBe("046d:c52b");
    expect(sanitizeVidPid("bad-vid")).toBe("");
    expect(sanitizeMacAddress("aa-bb-cc-dd-ee-ff")).toBe("AA:BB:CC:DD:EE:FF");
    expect(sanitizeMacAddress("not-a-mac")).toBe("");

    const mods = sanitizeModules(
      { kvmProvider: "input-leap", audioProvider: "native-os", pbp: false },
      defaultModulesConfig()
    );
    expect(mods.pbp).toBe(false);
    expect(mods.kvmProvider).toBe("input-leap");
    expect(mods.audioProvider).toBe("native-os");

    const hosts = sanitizeHosts(
      [
        {
          id: "peer",
          label: "Build Box",
          os: "linux",
          role: "peer",
          inputVcp: 17,
          usbVcp: "0x04", // factory-reset hard blocklist MUST be dropped
          usbValue: 1,
          peerUrl: "http://169.254.169.254/latest", // cloud metadata SSRF MUST be dropped
          wolMac: "00-11-22-33-44-55",
          usbHubVidPid: "1A2B:3C4D",
        },
        {
          id: "peer-lan",
          label: "LAN Peer",
          os: "windows",
          role: "peer",
          inputVcp: 18,
          peerUrl: "http://192.168.50.42:3850/",
        },
      ],
      []
    );
    expect(hosts.length).toBe(2);
    expect(hosts[0]?.usbVcp).toBeUndefined();
    expect(hosts[0]?.peerUrl).toBeUndefined();
    expect(hosts[0]?.wolMac).toBe("00:11:22:33:44:55");
    expect(hosts[0]?.usbHubVidPid).toBe("1a2b:3c4d");
    expect(hosts[1]?.peerUrl).toBe("http://192.168.50.42:3850");
  });

  test("keeps modes and hosts synchronized across store.patch()", () => {
    const cfgPath = join(tmpdir(), `panedeck-cfg-sync-${Date.now()}.json`);
    try {
      const store = createConfigStore(cfgPath);
      const patched = store.patch({
        hosts: [
          {
            id: "primary",
            label: "Studio Linux",
            os: "linux",
            role: "primary",
            inputVcp: 16,
          },
          {
            id: "peer",
            label: "Work Laptop",
            os: "macos",
            role: "peer",
            inputVcp: 18,
          },
        ],
      });
      expect(patched.modes.mac.label).toBe("Studio Linux");
      expect(patched.modes.mac.inputVcp).toBe(16);
      expect(patched.modes.windows.label).toBe("Work Laptop");
      expect(patched.modes.windows.inputVcp).toBe(18);
    } finally {
      rmSync(cfgPath, { force: true });
    }
  });

  test("resolves OS XDG config path, writes atomically with 0600, and sanitizes inputs/usbControls/presets/aliases/IPv6", () => {
    expect(resolveUserConfigPath({ XDG_CONFIG_HOME: "/tmp/xdg" }, "linux", "/home/u")).toBe(
      "/tmp/xdg/panedeck/config.json"
    );
    expect(resolveUserConfigPath({ APPDATA: "D:\\TestUser\\AppData\\Roaming" }, "win32", "D:\\TestUser")).toBe(
      join("D:\\TestUser\\AppData\\Roaming", "PaneDeck", "config.json")
    );

    const cfgPath = join(tmpdir(), `panedeck-cfg-mode-${Date.now()}.json`);
    try {
      const store = createConfigStore(cfgPath);
      store.read();
      if (process.platform !== "win32") {
        expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      }
    } finally {
      rmSync(cfgPath, { force: true });
    }

    const audio = sanitizeAudio({ windowsSshAlias: "-oProxyCommand=evil" }, defaultAudioConfig());
    expect(audio.windowsSshAlias).toBe("peer");

    expect(
      sanitizeInputs([{ id: "dp1", vcpValue: 15, hex: "0x0F", portLabel: "DP", deviceName: "PC" }], [])
    ).toHaveLength(1);
    expect(
      sanitizeUsbControls(
        [
          { id: "bad", label: "Reset", vcp: "0x04", value: 1 },
          { id: "ok", label: "KVM", vcp: "0xE7", value: 2 },
        ],
        []
      )
    ).toHaveLength(1);
    expect(
      sanitizePresets(
        [
          { id: "bad", name: "Nuke", actions: [{ vcp: "0xB0", value: 1 }] },
          { id: "good", name: "Bright", actions: [{ vcp: "0x10", value: 80 }] },
        ],
        []
      )
    ).toHaveLength(1);

    expect(isPrivateLanHost("[::1]")).toBe(true);
    expect(isPrivateLanHost("fe80::1%en0")).toBe(true);
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(isPrivateLanHost("192.0.2.10")).toBe(false);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});
