import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { renderANSI } from "uqr";
import { getDefaultAuthDirs } from "./auth";
import { APP_VERSION, BACKEND_ROOT, REPO_ROOT, createConfigStore } from "./config";
import { loadCommunityProfiles } from "./profiles";

const EXPLICIT_PORT = /^\d+$/.test(process.env.PORT?.trim() ?? "") ? process.env.PORT!.trim() : "";
const LISTEN_PORT = EXPLICIT_PORT || "3190";
const EXPLICIT_LOCAL_URL = process.env.PANEDECK_LOCAL_URL?.trim().replace(/\/+$/, "") || "";
const configuredPublicHost = (() => {
  try {
    return createConfigStore().read().publicHost?.trim() || "";
  } catch {
    return "";
  }
})();
const EXPLICIT_PUBLIC_URL = (
  process.env.PANEDECK_PUBLIC_URL ??
  process.env.PANEDECK_PUBLIC_ORIGIN ??
  ""
)
  .trim()
  .replace(/\/+$/, "");

async function isHttpAlive(url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.status < 500;
  } catch {
    // Local port probe refused or timed out; treat candidate port as inactive
    return false;
  }
}

let resolvedBaseUrlPromise: Promise<string> | null = null;

async function resolveActiveBaseUrl(): Promise<string> {
  if (EXPLICIT_LOCAL_URL) return EXPLICIT_LOCAL_URL;
  if (EXPLICIT_PORT) return `http://127.0.0.1:${EXPLICIT_PORT}`;
  if (!resolvedBaseUrlPromise) {
    resolvedBaseUrlPromise = (async () => {
      for (const port of ["3190", "3191"]) {
        const candidate = `http://127.0.0.1:${port}`;
        if (await isHttpAlive(`${candidate}/healthz`, 500)) return candidate;
      }
      if (/^https?:\/\//i.test(configuredPublicHost)) {
        const pub = configuredPublicHost.replace(/\/+$/, "");
        if (await isHttpAlive(`${pub}/healthz`, 2000)) return pub;
      }
      return "http://127.0.0.1:3190";
    })();
  }
  return resolvedBaseUrlPromise;
}

async function resolvePublicUrl(baseUrl: string): Promise<string> {
  if (EXPLICIT_PUBLIC_URL) return EXPLICIT_PUBLIC_URL;
  if (baseUrl.endsWith(":3191") && (await isHttpAlive("http://127.0.0.1:8190/", 1500))) {
    return "http://localhost:8190";
  }
  return (configuredPublicHost || baseUrl).replace(/\/+$/, "");
}

function loadToken(): string | null {
  const envTok = process.env.PANEDECK_WEB_TOKEN?.trim();
  if (envTok) return envTok;
  const tokenFile = join(getDefaultAuthDirs().configDir, "web.token");
  if (!existsSync(tokenFile)) return null;
  return readFileSync(tokenFile, "utf8").trim() || null;
}

interface PairIssueResponse {
  ok: boolean;
  code: string;
  formatted: string;
  expiresAt: string;
  ttlSeconds: number;
}

function resolveRunningFleetBackendHost(): string | null {
  const st = spawnSync("fleet", ["status"], { cwd: REPO_ROOT, encoding: "utf8" });
  if (st.status !== 0 || !st.stdout) return null;
  for (const line of st.stdout.split(/\r?\n/)) {
    const m = /^\s*panedeck-backend\s+RUNNING\s+([a-zA-Z0-9._-]+)\b/.exec(line);
    if (m?.[1]) return m[1];
  }
  return null;
}

function tryDelegatePairViaFleet(publicUrl: string): PairIssueResponse | null {
  if (process.env.PANEDECK_NO_FLEET_DELEGATE === "1") return null;
  const check = spawnSync("which", ["fleet"], { stdio: "ignore" });
  if (check.status !== 0) return null;
  const safeUrl = publicUrl.replace(/[^A-Za-z0-9:/._-]/g, "");
  const remoteCmd = `PANEDECK_NO_FLEET_DELEGATE=1 PORT=3191 PANEDECK_PUBLIC_URL=${safeUrl} bun run --cwd backend src/cli.ts pair --json`;
  const targetHost = resolveRunningFleetBackendHost();
  const fleetArgs = targetHost
    ? ["exec", "-H", targetHost, "--", "sh", "-c", remoteCmd]
    : ["exec", "--", "sh", "-c", remoteCmd];
  const res = spawnSync("fleet", fleetArgs, {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  if (res.status !== 0 || !res.stdout) return null;
  const lines = res.stdout.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as PairIssueResponse;
      if (parsed.ok && parsed.formatted) return parsed;
    } catch {
      // keep scanning stdout lines
    }
  }
  return null;
}

async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
  opts: { allowUnauthorizedReturnNull?: boolean } = {}
): Promise<T> {
  const baseUrl = await resolveActiveBaseUrl();
  const token = loadToken();
  if (!token) {
    if (opts.allowUnauthorizedReturnNull) return null as unknown as T;
    const tokenFile = join(getDefaultAuthDirs().configDir, "web.token");
    console.error(`Missing PaneDeck token at ${tokenFile}. Start the PaneDeck backend first.`);
    process.exit(1);
  }
  let res: Response;
  try {
    const extraHeaders =
      init.headers && typeof init.headers === "object" && !Array.isArray(init.headers)
        ? (init.headers as Record<string, string>)
        : undefined;
    res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(extraHeaders ?? undefined),
      },
    });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? "unreachable";
    console.error(
      `PaneDeck backend is not reachable at ${baseUrl} (${code}).\n` +
        `Start it with \`fleet up --profile backend -d\` (or \`fleet up\`), ` +
        `or pass PANEDECK_LOCAL_URL=<url>.`
    );
    process.exit(1);
  }
  const text = await res.text();
  let json: unknown = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (res.status === 401 && opts.allowUnauthorizedReturnNull) {
    return null as unknown as T;
  }
  if (!res.ok) {
    console.error(`PaneDeck API ${res.status} (${baseUrl}${path}):`, json);
    process.exit(1);
  }
  return json as T;
}

async function issuePairingCode(): Promise<{ pair: PairIssueResponse; publicUrl: string }> {
  const baseUrl = await resolveActiveBaseUrl();
  const publicUrl = await resolvePublicUrl(baseUrl);
  const direct = await apiFetch<PairIssueResponse | null>(
    "/api/auth/pair",
    { method: "POST" },
    { allowUnauthorizedReturnNull: baseUrl.endsWith(":3191") }
  );
  if (direct) return { pair: direct, publicUrl };

  const delegated = tryDelegatePairViaFleet(publicUrl);
  if (delegated) return { pair: delegated, publicUrl };

  console.error(
    `Unauthorized against dev backend at ${baseUrl} (token mismatch with remote Fleet runner).\n` +
      `Run via Fleet instead: fleet exec -- sh -c 'PORT=3191 PANEDECK_PUBLIC_URL=${publicUrl} bun run pair'`
  );
  process.exit(1);
}

function escapeXml(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function isSafeBrowserUrl(url: string): boolean {
  const s = url.trim();
  if (!/^https?:\/\//i.test(s)) return false;
  if (/[\x00-\x20\x7f&|^<>"'`;]/.test(s)) return false;
  return !/%(?![0-9A-Fa-f]{2})/.test(s);
}

function renderServiceTemplate(platform: NodeJS.Platform): {
  manager: string;
  targetPath: string;
  legacyPath?: string;
  content: string;
} {
  const home = homedir();
  const bunBin = process.execPath || "bun";
  if (platform === "darwin") {
    const label = "com.panedeck.server";
    const targetPath = join(home, "Library", "LaunchAgents", `${label}.plist`);
    const legacyPath = join(home, "Library", "LaunchAgents", "dev.panedeck.server.plist");
    const content = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
      `<plist version="1.0"><dict>`,
      `  <key>Label</key><string>${label}</string>`,
      `  <key>ProgramArguments</key><array>`,
      `    <string>${escapeXml(bunBin)}</string>`,
      `    <string>run</string>`,
      `    <string>${escapeXml(join(BACKEND_ROOT, "src", "index.ts"))}</string>`,
      `  </array>`,
      `  <key>WorkingDirectory</key><string>${escapeXml(BACKEND_ROOT)}</string>`,
      `  <key>EnvironmentVariables</key><dict><key>HOST</key><string>127.0.0.1</string><key>PORT</key><string>${LISTEN_PORT}</string><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>`,
      `  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>`,
      `  <key>ProcessType</key><string>Interactive</string><key>LegacyTimers</key><true/>`,
      `</dict></plist>`,
    ].join("\n");
    return { manager: "launchd", targetPath, legacyPath, content };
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
    : `[Unit]\nDescription=PaneDeck Universal Display & KVM Console\nAfter=network-online.target\n\n[Service]\nType=simple\nWorkingDirectory=%h/.local/share/panedeck/backend\nExecStart=/usr/local/bin/panedeck\nRestart=on-failure\n\n[Install]\nWantedBy=default.target`;
  const quoteSystemd = (arg: string) =>
    /[\s"\\]/.test(arg) ? `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : arg;
  return {
    manager: "systemd-user",
    targetPath,
    content: raw
      .replace(
        /\/usr\/local\/bin\/panedeck/g,
        `${quoteSystemd(bunBin)} run ${quoteSystemd(join(BACKEND_ROOT, "src", "index.ts"))}`
      )
      .replace(/%h\/\.local\/share\/panedeck\/backend/g, quoteSystemd(BACKEND_ROOT)),
  };
}

function installUserService(def: ReturnType<typeof renderServiceTemplate>): void {
  if (process.platform === "win32") {
    const entry = join(BACKEND_ROOT, "src", "index.ts");
    const r = spawnSync("schtasks.exe", [
      "/Create", "/F", "/TN", "PaneDeck-Server", "/SC", "ONLOGON", "/TR", `"${process.execPath}" run "${entry}"`,
    ], { encoding: "utf8" });
    if (r.status !== 0) {
      console.error(r.stderr || "Failed to install Scheduled Task");
      process.exit(1);
    }
    return;
  }
  mkdirSync(dirname(def.targetPath), { recursive: true });
  writeFileSync(def.targetPath, def.content + "\n", "utf8");
  if (process.platform === "darwin") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    spawnSync("launchctl", ["bootout", `gui/${uid}`, def.targetPath], { stdio: "ignore" });
    const r = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, def.targetPath], { stdio: "inherit" });
    if (r.status !== 0) process.exit(r.status ?? 1);
    return;
  }
  spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
  const r = spawnSync("systemctl", ["--user", "enable", "--now", "panedeck.service"], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

function uninstallUserService(def: ReturnType<typeof renderServiceTemplate>): void {
  if (process.platform === "win32") {
    spawnSync("schtasks.exe", ["/Delete", "/F", "/TN", "PaneDeck-Server"], { stdio: "inherit" });
    return;
  }
  if (process.platform !== "darwin") {
    spawnSync("systemctl", ["--user", "disable", "--now", "panedeck.service"], { stdio: "ignore" });
    rmSync(def.targetPath, { force: true });
    return;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  const targets = [def.targetPath, def.legacyPath].filter((p): p is string => Boolean(p && existsSync(p)));
  for (const p of targets) {
    spawnSync("launchctl", ["bootout", `gui/${uid}`, p], { stdio: "ignore" });
    rmSync(p, { force: true });
  }
}

const rawArg = process.argv[2] ?? "help";
const wantsHelp = process.argv.slice(2).some((a) => a === "-h" || a === "--help");
const cmd = wantsHelp && rawArg !== "demo" ? "help" : rawArg === "--demo" ? "demo" : rawArg;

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
    const jsonOut = process.argv.includes("--json");
    const { pair: res, publicUrl } = await issuePairingCode();
    const url = `${publicUrl}/#pair=${encodeURIComponent(res.formatted)}`;
    if (jsonOut) {
      console.log(JSON.stringify({ ok: true, formatted: res.formatted, url, expiresAt: res.expiresAt, ttlSeconds: res.ttlSeconds }));
      break;
    }
    if (!isSafeBrowserUrl(url)) {
      console.error(`Refusing unsafe browser URL: ${url}`);
      process.exit(1);
    }
    console.log(`Opening ${publicUrl} with a single-use pairing session (${res.ttlSeconds}s)...`);
    if (process.platform === "darwin") {
      if (spawnSync("open", [url], { stdio: "ignore" }).status !== 0) console.log(`Open: ${url}`);
    } else if (process.platform === "linux") {
      if (spawnSync("xdg-open", [url], { stdio: "ignore" }).status !== 0) console.log(`Open: ${url}`);
    } else if (process.platform === "win32") {
      const r = spawnSync("cmd.exe", ["/c", "start", "", url.replace(/%/g, "^%")], { stdio: "ignore" });
      if (r.status !== 0) console.log(`Open: ${url}`);
    } else {
      console.log(`Open: ${url}`);
    }
    break;
  }
  case "pair": {
    const jsonOut = process.argv.includes("--json");
    const { pair: res, publicUrl } = await issuePairingCode();
    const url = `${publicUrl}/#pair=${encodeURIComponent(res.formatted)}`;
    if (jsonOut) {
      console.log(JSON.stringify({ ok: true, code: res.code, formatted: res.formatted, url, expiresAt: res.expiresAt, ttlSeconds: res.ttlSeconds }));
      break;
    }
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
    const baseUrl = await resolveActiveBaseUrl();
    const publicUrl = await resolvePublicUrl(baseUrl);
    const res = await apiFetch<{
      ok: boolean;
      ticket: string;
      expiresAt: string;
      ttlSeconds: number;
    }>("/api/auth/ticket", { method: "POST" });
    console.log(`${publicUrl}/?ticket=${encodeURIComponent(res.ticket)}`);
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
      console.log(JSON.stringify({ ok: true, dryRun: true, action: sub, platform: process.platform, manager: def.manager, target: def.targetPath, preview: def.content }, null, 2));
      break;
    }
    if (sub === "install") {
      installUserService(def);
      console.log(`Installed PaneDeck user service via ${def.manager}: ${def.targetPath}`);
    } else if (sub === "uninstall") {
      uninstallUserService(def);
      console.log(`Removed PaneDeck user service (${def.targetPath}).`);
    } else {
      const activeTarget =
        process.platform === "darwin" && !existsSync(def.targetPath) && def.legacyPath && existsSync(def.legacyPath)
          ? def.legacyPath
          : def.targetPath;
      const installed =
        process.platform === "win32"
          ? spawnSync("schtasks.exe", ["/Query", "/TN", "PaneDeck-Server"], { stdio: "ignore" }).status === 0
          : existsSync(activeTarget);
      console.log(JSON.stringify({ ok: true, platform: process.platform, manager: def.manager, target: activeTarget, installed }));
    }
    break;
  }
  case "udev": {
    console.log("\n  Linux DDC/CI, HID & Remote Input (/dev/uinput) Udev Setup\n");
    console.log("  sudo cp packaging/linux/99-panedeck-ddc.rules /etc/udev/rules.d/99-panedeck-ddc.rules");
    console.log('  echo \'KERNEL=="uinput", GROUP="input", MODE="0660", TAG+="uaccess"\' | sudo tee /etc/udev/rules.d/99-panedeck-uinput.rules');
    console.log('  sudo usermod -aG i2c,input "$USER"');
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
      console.log(`  • Linux I2C/Input: Run 'bun run --cwd backend src/cli.ts udev' for /dev/i2c-*, /dev/hidraw*, and /dev/uinput permissions`);
    }
    console.log("");
    break;
  }
  default: {
    console.log(`Usage: panedeck <open|pair|ticket|demo|pin|service|udev|sessions|revoke-all|rotate-token|doctor> (v${APP_VERSION})`);
    console.log("  open                   Open PaneDeck signed in immediately (one-time)");
    console.log("  pair                   Show scannable Terminal QR + 60-bit code for phone/tablet");
    console.log("  ticket                 Generate a short-lived one-time sign-in ticket URL");
    console.log("  demo                   Launch ephemeral 2-monitor + PBP simulator (no hardware needed)");
    console.log("  pin set <6-8 digits>   Configure 6-8 digit fallback PIN");
    console.log("  service <install|status|uninstall> [--dry-run]   Manage user background service");
    console.log("  udev                   Print Linux i2c/hidraw/uinput udev rules instructions");
    console.log("  sessions               List active signed-in devices");
    console.log("  revoke-all             Sign out every device immediately");
    console.log("  rotate-token           Rotate 256-bit ~/.config/panedeck/web.token");
    console.log("  doctor                 Check native hardware worker, profiles, and permissions");
    console.log("  Note: Display/VCP, TUI, wake, power, and remote commands live in the native `panedeck` CLI (`panedeck --help`).");
    break;
  }
}
