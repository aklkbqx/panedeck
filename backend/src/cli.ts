import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { renderANSI } from "uqr";
import { getDefaultAuthDirs } from "./auth";
import { APP_VERSION, BACKEND_ROOT, REPO_ROOT, createConfigStore } from "./config";
import { loadCommunityProfiles } from "./profiles";

const LISTEN_PORT = /^\d+$/.test(process.env.PORT?.trim() ?? "") ? process.env.PORT!.trim() : "3190";
const BASE_URL = (process.env.PANEDECK_LOCAL_URL ?? `http://127.0.0.1:${LISTEN_PORT}`).replace(/\/+$/, "");
const configuredPublicHost = (() => {
  try {
    return createConfigStore().read().publicHost?.trim() || "";
  } catch {
    return "";
  }
})();
const PUBLIC_URL = (
  process.env.PANEDECK_PUBLIC_URL ??
  process.env.PANEDECK_PUBLIC_ORIGIN ??
  (configuredPublicHost || BASE_URL)
).replace(/\/+$/, "");

function loadToken(): string {
  const envTok = process.env.PANEDECK_WEB_TOKEN?.trim();
  if (envTok) return envTok;
  const tokenFile = join(getDefaultAuthDirs().configDir, "web.token");
  if (!existsSync(tokenFile)) {
    console.error(`Missing PaneDeck token at ${tokenFile}. Start the PaneDeck backend first.`);
    process.exit(1);
  }
  return readFileSync(tokenFile, "utf8").trim();
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = loadToken();
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let json: unknown = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    console.error(`PaneDeck API ${res.status}:`, json);
    process.exit(1);
  }
  return json as T;
}

function renderServiceTemplate(platform: NodeJS.Platform): {
  manager: string;
  targetPath: string;
  content: string;
} {
  const home = homedir();
  const bunBin = process.execPath || "bun";
  if (platform === "darwin") {
    const label = "dev.panedeck.server";
    const targetPath = join(home, "Library", "LaunchAgents", `${label}.plist`);
    const content = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
      `<plist version="1.0">`,
      `<dict>`,
      `  <key>Label</key><string>${label}</string>`,
      `  <key>ProgramArguments</key>`,
      `  <array>`,
      `    <string>${bunBin}</string>`,
      `    <string>run</string>`,
      `    <string>${join(BACKEND_ROOT, "src", "index.ts")}</string>`,
      `  </array>`,
      `  <key>WorkingDirectory</key><string>${BACKEND_ROOT}</string>`,
      `  <key>EnvironmentVariables</key><dict><key>HOST</key><string>127.0.0.1</string><key>PORT</key><string>${LISTEN_PORT}</string></dict>`,
      `  <key>RunAtLoad</key><true/>`,
      `  <key>KeepAlive</key><true/>`,
      `</dict>`,
      `</plist>`,
    ].join("\n");
    return { manager: "launchd", targetPath, content };
  }
  if (platform === "win32") {
    const entry = join(BACKEND_ROOT, "src", "index.ts");
    const cmd = `schtasks.exe /Create /F /TN PaneDeck-Server /SC ONLOGON /TR "\\"${bunBin}\\" run \\"${entry}\\""`;
    return { manager: "schtasks", targetPath: "PaneDeck-Server", content: cmd };
  }
  const targetPath = join(home, ".config", "systemd", "user", "panedeck.service");
  const templatePath = join(REPO_ROOT, "packaging", "linux", "panedeck.service");
  const raw = existsSync(templatePath)
    ? readFileSync(templatePath, "utf8")
    : [
        `[Unit]`,
        `Description=PaneDeck Universal Display & KVM Console`,
        `After=network-online.target`,
        ``,
        `[Service]`,
        `Type=simple`,
        `WorkingDirectory=%h/.local/share/panedeck/backend`,
        `ExecStart=/usr/local/bin/panedeck`,
        `Restart=on-failure`,
        ``,
        `[Install]`,
        `WantedBy=default.target`,
      ].join("\n");
  return {
    manager: "systemd-user",
    targetPath,
    content: raw
      .replace(/\/usr\/local\/bin\/panedeck/g, `${bunBin} run ${join(BACKEND_ROOT, "src", "index.ts")}`)
      .replace(/%h\/\.local\/share\/panedeck\/backend/g, BACKEND_ROOT),
  };
}

const rawArg = process.argv[2] ?? "help";
const cmd = rawArg === "--demo" ? "demo" : rawArg;

switch (cmd) {
  case "demo": {
    const extraArgs = process.argv.slice(3);
    const proc = spawnSync(
      process.execPath,
      ["run", join(BACKEND_ROOT, "src", "index.ts"), "--demo", ...extraArgs],
      { stdio: "inherit" }
    );
    process.exit(proc.status ?? 0);
  }
  case "open": {
    const res = await apiFetch<{
      ok: boolean;
      formatted: string;
      expiresAt: string;
      ttlSeconds: number;
    }>("/api/auth/pair", { method: "POST" });
    const url = `${PUBLIC_URL}/#pair=${encodeURIComponent(res.formatted)}`;
    console.log(`Opening ${PUBLIC_URL} with a single-use pairing session (${res.ttlSeconds}s)...`);
    if (process.platform === "darwin") {
      spawnSync("open", [url], { stdio: "ignore" });
    } else if (process.platform === "linux") {
      spawnSync("xdg-open", [url], { stdio: "ignore" });
    } else if (process.platform === "win32") {
      const r = spawnSync("cmd.exe", ["/c", "start", "", url], { stdio: "ignore" });
      if (r.status !== 0) console.log(`Open: ${url}`);
    } else {
      console.log(`Open: ${url}`);
    }
    break;
  }
  case "pair": {
    const res = await apiFetch<{
      ok: boolean;
      code: string;
      formatted: string;
      expiresAt: string;
      ttlSeconds: number;
    }>("/api/auth/pair", { method: "POST" });
    const url = `${PUBLIC_URL}/#pair=${encodeURIComponent(res.formatted)}`;
    let copiedNote = "";
    if (process.platform === "darwin") {
      const cp = spawnSync("pbcopy", [], { input: res.formatted, encoding: "utf8" });
      if (cp.status === 0) copiedNote = " (copied to clipboard!)";
    }
    console.log("\n  PaneDeck One-Time Device Pairing (60-bit, single-use · 3 min)\n");
    console.log(renderANSI(url, { ecc: "M", border: 2 }));
    console.log(`  • Code:    ${res.formatted}${copiedNote}`);
    console.log(`  • Link:    ${url}`);
    console.log(`  • Expires: ${res.expiresAt} (${res.ttlSeconds}s)\n`);
    break;
  }
  case "ticket": {
    const res = await apiFetch<{
      ok: boolean;
      ticket: string;
      expiresAt: string;
      ttlSeconds: number;
    }>("/api/auth/ticket", { method: "POST" });
    console.log(`${PUBLIC_URL}/?ticket=${encodeURIComponent(res.ticket)}`);
    break;
  }
  case "pin": {
    const sub = process.argv[3];
    const pinVal = process.argv[4]?.trim() ?? "";
    if (sub !== "set" || !/^\d{6,8}$/.test(pinVal)) {
      console.error("Usage: panedeck pin set <6-8 digits>");
      process.exit(1);
    }
    const res = await apiFetch<{ ok: boolean }>("/api/auth/pin", {
      method: "PUT",
      body: JSON.stringify({ pin: pinVal }),
    });
    console.log(res.ok ? "Updated 6-8 digit PaneDeck fallback PIN." : "PIN update failed.");
    break;
  }
  case "service": {
    const sub = process.argv[3] ?? "status";
    const dryRun = process.argv.includes("--dry-run");
    const def = renderServiceTemplate(process.platform);
    if (dryRun) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            dryRun: true,
            action: sub,
            platform: process.platform,
            manager: def.manager,
            target: def.targetPath,
            preview: def.content,
          },
          null,
          2
        )
      );
      break;
    }
    if (sub === "install") {
      if (process.platform === "win32") {
        const entry = join(BACKEND_ROOT, "src", "index.ts");
        const r = spawnSync("schtasks.exe", [
          "/Create",
          "/F",
          "/TN",
          "PaneDeck-Server",
          "/SC",
          "ONLOGON",
          "/TR",
          `"${process.execPath}" run "${entry}"`,
        ], { encoding: "utf8" });
        if (r.status !== 0) {
          console.error(r.stderr || "Failed to install Scheduled Task");
          process.exit(1);
        }
      } else {
        mkdirSync(dirname(def.targetPath), { recursive: true });
        writeFileSync(def.targetPath, def.content + "\n", "utf8");
        if (process.platform === "darwin") {
          const uid = typeof process.getuid === "function" ? process.getuid() : 501;
          spawnSync("launchctl", ["bootstrap", `gui/${uid}`, def.targetPath], { stdio: "inherit" });
        } else {
          spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
          spawnSync("systemctl", ["--user", "enable", "--now", "panedeck.service"], { stdio: "inherit" });
        }
      }
      console.log(`Installed PaneDeck user service via ${def.manager}: ${def.targetPath}`);
    } else if (sub === "uninstall") {
      if (process.platform === "win32") {
        spawnSync("schtasks.exe", ["/Delete", "/F", "/TN", "PaneDeck-Server"], { stdio: "inherit" });
      } else {
        if (process.platform === "darwin") {
          const uid = typeof process.getuid === "function" ? process.getuid() : 501;
          spawnSync("launchctl", ["bootout", `gui/${uid}`, def.targetPath], { stdio: "ignore" });
        } else {
          spawnSync("systemctl", ["--user", "disable", "--now", "panedeck.service"], { stdio: "ignore" });
        }
        rmSync(def.targetPath, { force: true });
      }
      console.log(`Removed PaneDeck user service (${def.targetPath}).`);
    } else {
      const installed =
        process.platform === "win32"
          ? spawnSync("schtasks.exe", ["/Query", "/TN", "PaneDeck-Server"], {
              stdio: "ignore",
            }).status === 0
          : existsSync(def.targetPath);
      console.log(
        JSON.stringify({
          ok: true,
          platform: process.platform,
          manager: def.manager,
          target: def.targetPath,
          installed,
        })
      );
    }
    break;
  }
  case "udev": {
    console.log("\n  Linux DDC/CI & HID Udev Setup\n");
    console.log("  sudo cp packaging/linux/99-panedeck-ddc.rules /etc/udev/rules.d/99-panedeck-ddc.rules");
    console.log('  sudo usermod -aG i2c "$USER"');
    console.log("  sudo udevadm control --reload-rules && sudo udevadm trigger\n");
    break;
  }
  case "sessions": {
    const res = await apiFetch<{
      ok: boolean;
      sessions: Array<{
        sid: string;
        deviceLabel: string;
        authMethod: string;
        lastIp: string;
        lastSeenAt: string;
      }>;
    }>("/api/auth/sessions");
    if (!res.sessions.length) {
      console.log("No active web sessions.");
      break;
    }
    for (const s of res.sessions) {
      console.log(
        `${s.sid.slice(0, 10)}  ${s.deviceLabel.padEnd(20)}  ${s.authMethod.padEnd(8)}  ${s.lastIp.padEnd(15)}  ${s.lastSeenAt}`
      );
    }
    break;
  }
  case "revoke-all": {
    await apiFetch("/api/auth/logout-all", { method: "POST" });
    console.log("All PaneDeck web sessions revoked.");
    break;
  }
  case "rotate-token": {
    const res = await apiFetch<{ ok: boolean; rotated: boolean }>("/api/auth/token/rotate", {
      method: "POST",
    });
    console.log(
      res.rotated ? "Rotated 256-bit PaneDeck web.token successfully." : "Rotate failed."
    );
    break;
  }
  case "doctor": {
    const hwBin = join(
      BACKEND_ROOT,
      "native",
      process.platform === "win32" ? "panedeck-hw-bin.exe" : "panedeck-hw-bin"
    );
    const dirs = getDefaultAuthDirs();
    const profiles = loadCommunityProfiles();
    console.log(`\n  PaneDeck Hardware & Security Doctor (v${APP_VERSION})\n`);
    console.log(`  • Platform:        ${process.platform} (${process.arch})`);
    console.log(`  • Rust worker:     ${existsSync(hwBin) ? "OK (" + hwBin + ")" : "missing (run: bun run build:hw)"}`);
    console.log(`  • Profiles:        ${profiles.length} CC0-1.0 display profiles loaded`);
    console.log(`  • Auth dir:        ${dirs.configDir}`);
    if (process.platform === "linux") {
      console.log(`  • Linux I2C hint:  Run 'bun run --cwd backend src/cli.ts udev' for /dev/i2c-* and /dev/hidraw* permissions`);
    }
    console.log("");
    break;
  }
  default: {
    console.log(`Usage: panedeck <open|pair|demo|pin|service|udev|sessions|revoke-all|rotate-token|doctor> (v${APP_VERSION})`);
    console.log("  open                   Open PaneDeck signed in immediately (one-time)");
    console.log("  pair                   Show scannable Terminal QR + 60-bit code for phone/tablet");
    console.log("  demo                   Launch ephemeral 2-monitor + PBP simulator (no hardware needed)");
    console.log("  pin set <6-8 digits>   Configure 6-8 digit fallback PIN");
    console.log("  service <install|status|uninstall> [--dry-run]   Manage user background service");
    console.log("  udev                   Print Linux i2c/hidraw udev rules instructions");
    console.log("  sessions               List active signed-in devices");
    console.log("  revoke-all             Sign out every device immediately");
    console.log("  rotate-token           Rotate 256-bit ~/.config/panedeck/web.token");
    console.log("  doctor                 Check native hardware worker, profiles, and permissions");
    break;
  }
}
