import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLinuxPlatformAdapter,
  createMacosPlatformAdapter,
  createWindowsPlatformAdapter,
  parseMacIoregUsb,
  parsePactlSinks,
  parseWindowsPnpUsb,
  parseWpctlSinks,
  parseWpctlSources,
  readLinuxSysfsUsb,
} from "../src/platform";
import { execPlatformQuiet } from "../src/platform/types";

describe("PlatformAdapter cross-OS abstractions", () => {
  it("darwin: parses ioreg IOUSB VID:PID nodes, binds hub VID:PID, detects KVM & CoreAudio", async () => {
    const sampleIoreg = [
      "+-o Root@0",
      "  +-o AppleUSBXHCI Root Hub Simulation@00000000",
      '    +-o USB3.2 Hub@01100000',
      '        "idVendor" = 0x0bda',
      '        "idProduct" = 0x5411',
      '        "bDeviceClass" = 9',
      "      +-o 4K WebCam@01120000",
      '          "idVendor" = 1133',
      '          "idProduct" = 2194',
      '          "USB Vendor Name" = "Logi"',
    ].join("\n");

    const parsed = parseMacIoregUsb(sampleIoreg);
    expect(parsed.some((d) => d.vidPid === "0bda:5411" && d.isHub)).toBe(true);
    expect(parsed.some((d) => d.vidPid === "046d:0892")).toBe(true);

    const adapter = createMacosPlatformAdapter({
      exec: async (cmd) => {
        if (cmd[0] === "ioreg") return { code: 0, stdout: sampleIoreg, stderr: "" };
        if (cmd[1] === "audio-devices") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              defaultOutput: "Monitor Speakers",
              outputs: ["Monitor Speakers", "Studio DAC"],
              inputs: ["Built-in Mic"],
            }),
            stderr: "",
          };
        }
        if (cmd[1] === "audio-set-output") {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, previous: "Monitor Speakers", selected: cmd[2] }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      exists: (p) => p.includes("input-leaps"),
      hwBin: "/fake/panedeck-hw-bin",
    });

    const boundPresent = await adapter.inspectUsbHub({ vidPid: "0bda:5411" });
    expect(boundPresent.hubAttachedToMac).toBe(true);
    expect(boundPresent.matchedVidPid).toBe("0bda:5411");

    const boundMissing = await adapter.inspectUsbHub({ vidPid: "ffff:0001" });
    expect(boundMissing.hubAttachedToMac).toBe(false);

    expect(adapter.detectKvmBinary("input-leap")).not.toBeNull();
    expect(adapter.detectKvmBinary("deskflow")).toBeNull();

    const audio = await adapter.inspectAudioDevices();
    expect(audio?.outputs).toEqual(["Monitor Speakers", "Studio DAC"]);
    const switched = await adapter.setDefaultAudioOutput("Studio DAC");
    expect(switched.ok).toBe(true);
    expect(switched.selected).toBe("Studio DAC");

    const ddcCalls: string[][] = [];
    const diAdapter = createMacosPlatformAdapter({
      hwBin: null,
      ddc: {
        run: async (args) => {
          ddcCalls.push(args);
          return { ok: true, previous: "Monitor Speakers", selected: args[1] };
        },
      },
    });
    const diSwitched = await diAdapter.setDefaultAudioOutput("Studio DAC");
    expect(diSwitched).toEqual({ ok: true, previous: "Monitor Speakers", selected: "Studio DAC" });
    expect(ddcCalls).toEqual([["audio-set-output", "Studio DAC"]]);

    const unavailableAdapter = createMacosPlatformAdapter({ hwBin: null });
    expect(await unavailableAdapter.setDefaultAudioOutput("Studio DAC")).toEqual({
      ok: false,
      error: "coreaudio_unavailable",
    });
  });

  it("win32: parses PnP USB VID:PID, PowerShell audio inventory & schtasks KVM", async () => {
    const samplePnp = JSON.stringify([
      { FriendlyName: "Generic SuperSpeed USB Hub", InstanceId: "USB\\VID_0BDA&PID_0411\\5&1234" },
      { FriendlyName: "USB Optical Mouse", InstanceId: "USB\\VID_046D&PID_C077\\6&999" },
    ]);
    const devs = parseWindowsPnpUsb(samplePnp);
    expect(devs.length).toBe(2);
    expect(devs[0]?.vidPid).toBe("0bda:0411");
    expect(devs[0]?.isHub).toBe(true);

    const calls: string[][] = [];
    const adapter = createWindowsPlatformAdapter({
      exec: async (cmd) => {
        calls.push(cmd);
        if (cmd[0] === "powershell.exe" && cmd.join(" ").includes("Get-PnpDevice")) {
          return { code: 0, stdout: samplePnp, stderr: "" };
        }
        if (cmd[0] === "powershell.exe" && cmd.join(" ").includes("Get-AudioDevice")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              defaultOutput: "Speakers (Realtek)",
              outputs: ["Speakers (Realtek)", "PHL Display Audio"],
              inputs: [],
            }),
            stderr: "",
          };
        }
        if (cmd[0] === "schtasks.exe" && cmd.includes("/Query")) {
          return { code: 0, stdout: "Status: Running", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      exists: (p) => p.includes("deskflow-core.exe"),
      hwBin: null,
    });

    const usb = await adapter.inspectUsbHub({ vidPid: "0bda:0411" });
    expect(usb.hubAttachedToMac).toBe(true);
    expect(usb.matchedVidPid).toBe("0bda:0411");

    const svc = await adapter.getKvmServiceStatus("PaneDeck-KVM", "deskflow");
    expect(svc.installed).toBe(true);
    expect(svc.running).toBe(true);
    expect(svc.manager).toBe("schtasks");

    const aud = await adapter.inspectAudioDevices();
    expect(aud?.defaultOutput).toBe("Speakers (Realtek)");
  });

  it("linux: reads sysfs /sys/bus/usb/devices, prefers PipeWire wpctl & falls back to PulseAudio pactl", async () => {
    const tmpSys = mkdtempSync(join(tmpdir(), "panedeck-sysfs-usb-"));
    try {
      mkdirSync(join(tmpSys, "usb1"));
      writeFileSync(join(tmpSys, "usb1", "idVendor"), "1d6b\n");
      writeFileSync(join(tmpSys, "usb1", "idProduct"), "0003\n");

      mkdirSync(join(tmpSys, "1-2"));
      writeFileSync(join(tmpSys, "1-2", "idVendor"), "2109\n");
      writeFileSync(join(tmpSys, "1-2", "idProduct"), "2817\n");
      writeFileSync(join(tmpSys, "1-2", "bDeviceClass"), "09\n");
      writeFileSync(join(tmpSys, "1-2", "product"), "Monitor USB3 Hub\n");

      mkdirSync(join(tmpSys, "1-2:1.0")); // interface dir must be skipped

      const usbList = readLinuxSysfsUsb(tmpSys);
      expect(usbList.length).toBe(1);
      expect(usbList[0]?.vidPid).toBe("2109:2817");
      expect(usbList[0]?.isHub).toBe(true);

      const wpctlSample = [
        "Audio",
        " ├─ Sinks:",
        " │  *   46. Built-in Audio Analog Stereo [vol: 0.75]",
        " │      52. PHL 499P9 DisplayPort Audio [vol: 1.00]",
        " └─ Sources:",
      ].join("\n");
      const parsedWp = parseWpctlSinks(wpctlSample);
      expect(parsedWp.length).toBe(2);
      expect(parsedWp[0]?.id).toBe("46");
      expect(parsedWp[1]?.id).toBe("52");

      let wpAvailable = true;
      const cmds: string[][] = [];
      const linuxAdapter = createLinuxPlatformAdapter({
        sysUsbRoot: tmpSys,
        exists: (p) => p === "/usr/bin/input-leaps",
        exec: async (cmd) => {
          cmds.push(cmd);
          if (cmd[0] === "wpctl") {
            if (!wpAvailable) return { code: 127, stdout: "", stderr: "not found" };
            if (cmd[1] === "status") return { code: 0, stdout: wpctlSample, stderr: "" };
            return { code: 0, stdout: "", stderr: "" };
          }
          if (cmd[0] === "pactl" && cmd[1] === "info") {
            return { code: 0, stdout: "Default Sink: alsa_output.pci-analog", stderr: "" };
          }
          if (cmd[0] === "pactl" && cmd[1] === "list") {
            return {
              code: 0,
              stdout: "0\talsa_output.pci-analog\tPipeWire\ts32le 2ch 48000Hz\tRUNNING\n1\talsa_output.usb-dac\tPipeWire\ts32le 2ch 48000Hz\tIDLE",
              stderr: "",
            };
          }
          if (cmd[0] === "systemctl") {
            return { code: 0, stdout: "active", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      });

      const hub = await linuxAdapter.inspectUsbHub({ vidPid: "2109:2817" });
      expect(hub.hubAttachedToMac).toBe(true);

      const setWp = await linuxAdapter.setDefaultAudioOutput("PHL 499P9");
      expect(setWp.ok).toBe(true);
      expect(cmds.some((c) => c[0] === "wpctl" && c[1] === "set-default" && c[2] === "52")).toBe(true);

      wpAvailable = false;
      const setPactl = await linuxAdapter.setDefaultAudioOutput("usb-dac");
      expect(setPactl.ok).toBe(true);
      expect(
        cmds.some((c) => c[0] === "pactl" && c[1] === "set-default-sink" && c[2] === "alsa_output.usb-dac")
      ).toBe(true);
      expect(parsePactlSinks("Default Sink: a", "0\ta\t...\n")?.outputs).toEqual(["a"]);
      expect(linuxAdapter.detectKvmBinary("input-leap")).toBe("/usr/bin/input-leaps");
    } finally {
      rmSync(tmpSys, { recursive: true, force: true });
    }
  });

  it("security & edge regressions: Windows audio env passing, macOS Apple display hubs & stop errors, Linux inputs, exec timeout", async () => {
    // 1. Windows setDefaultAudioOutput passes Unicode smart-quote device names strictly via env (zero PS interpolation)
    let capturedCmd: string[] = [];
    let capturedEnv: Record<string, string> | undefined;
    const winAdapter = createWindowsPlatformAdapter({
      exec: async (cmd, _timeout, env) => {
        capturedCmd = cmd;
        capturedEnv = env;
        return { code: 0, stdout: JSON.stringify({ ok: true, selected: "Safe" }), stderr: "" };
      },
      hwBin: null,
    });
    const injectionPayload = "Speaker’; calc.exe; #";
    const winRes = await winAdapter.setDefaultAudioOutput(injectionPayload);
    expect(winRes.ok).toBe(true);
    expect(capturedCmd.join(" ")).not.toContain("calc.exe");
    expect(capturedCmd.join(" ")).toContain("$env:PANEDECK_AUDIO_DEVICE");
    expect(capturedEnv?.PANEDECK_AUDIO_DEVICE).toBe(injectionPayload);

    // 2. macOS preserves external Apple display USB hubs while filtering internal Apple controllers, and surfaces stop errors
    const macIoreg = [
      "+-o AppleUSBXHCI Root Hub Simulation@00000000",
      '    "idVendor" = 0x05ac',
      '    "idProduct" = 0x8007',
      "  +-o Apple Studio Display@01100000",
      '      "idVendor" = 0x05ac',
      '      "idProduct" = 0x1114',
      '      "bDeviceClass" = 9',
    ].join("\n");
    const macDevs = parseMacIoregUsb(macIoreg);
    expect(macDevs.some((d) => d.vidPid === "05ac:1114" && d.name === "Apple Studio Display")).toBe(true);
    expect(macDevs.some((d) => d.vidPid === "05ac:8007")).toBe(false);

    const macErrAdapter = createMacosPlatformAdapter({
      exec: async () => ({ code: 1, stdout: "", stderr: "Operation not permitted" }),
      hwBin: null,
    });
    const stopRes = await macErrAdapter.stopKvmService("org.deskflow.server", "deskflow");
    expect(stopRes.ok).toBe(false);

    // 3. Linux parses PipeWire Sources & PulseAudio non-monitor sources into inputs
    const wpWithSources = [
      "Audio",
      " ├─ Sinks:",
      " │  *   46. Built-in Audio Analog Stereo [vol: 0.75]",
      " └─ Sources:",
      "    *   55. USB Condenser Mic [vol: 0.90]",
    ].join("\n");
    expect(parseWpctlSources(wpWithSources)).toEqual([
      { isDefault: true, id: "55", name: "USB Condenser Mic" },
    ]);
    const paInv = parsePactlSinks(
      "Default Sink: alsa_output.pci",
      "0\talsa_output.pci\tPipeWire\n",
      "1\talsa_output.pci.monitor\tPipeWire\n2\talsa_input.usb_mic\tPipeWire\n"
    );
    expect(paInv?.inputs).toEqual(["alsa_input.usb_mic"]);

    // 4. execPlatformQuiet returns 124 promptly on timeout without hanging
    const t0 = Date.now();
    const timed = await execPlatformQuiet(["/bin/sleep", "5"], 120);
    expect(timed.code).toBe(124);
    expect(timed.stderr).toBe("exec_timeout");
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});
