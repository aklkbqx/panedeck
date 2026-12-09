import { createLinuxPlatformAdapter } from "./linux";
import { createMacosPlatformAdapter } from "./macos";
import { execPlatformQuiet, type PlatformAdapter, type PlatformAdapterOptions } from "./types";
import { createWindowsPlatformAdapter } from "./windows";

export { execPlatformQuiet };

export type {
  AudioDeviceInventory,
  LocalSocketSnapshot,
  LocalTcpSocket,
  LocalUdpSocket,
  PlatformAdapter,
  PlatformAdapterOptions,
  PlatformExecFn,
  PlatformExecResult,
  PlatformId,
  PlatformServiceStatus,
  UsbDeviceInfo,
  UsbHubInspection,
} from "./types";

export { createMacosPlatformAdapter, parseMacIoregUsb } from "./macos";
export {
  createWindowsPlatformAdapter,
  parseWindowsAudioJson,
  parseWindowsPnpUsb,
} from "./windows";
export {
  createLinuxPlatformAdapter,
  parsePactlSinks,
  parseWpctlSinks,
  parseWpctlSources,
  readLinuxSysfsUsb,
} from "./linux";

export function createPlatformAdapter(
  platform: NodeJS.Platform = process.platform,
  opts?: PlatformAdapterOptions
): PlatformAdapter {
  if (platform === "win32") return createWindowsPlatformAdapter(opts);
  if (platform === "linux") return createLinuxPlatformAdapter(opts);
  return createMacosPlatformAdapter(opts);
}
