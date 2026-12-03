import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_VERSION, REPO_ROOT } from "../backend/src/config";

function argVal(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function resolveTargetPlatform(target?: string): { osLabel: string; arch: string; isWindows: boolean } {
  if (!target) {
    const isWin = process.platform === "win32";
    return { osLabel: isWin ? "windows" : process.platform, arch: process.arch, isWindows: isWin };
  }
  const low = target.toLowerCase();
  const isWindows = low.includes("windows");
  const osLabel = isWindows
    ? "windows"
    : low.includes("darwin") || low.includes("macos")
      ? "darwin"
      : low.includes("linux")
        ? "linux"
        : process.platform;
  const arch = low.includes("arm64") || low.includes("aarch64")
    ? "arm64"
    : low.includes("x64") || low.includes("x86_64") || low.includes("amd64")
      ? "x64"
      : process.arch;
  return { osLabel, arch, isWindows };
}

const version = argVal("--version") ?? `v${APP_VERSION}`;
const target = argVal("--target");
const cliBinOverride = argVal("--cli-bin");
const hwBinOverride = argVal("--hw-bin");
const dryRun = process.argv.includes("--dry-run");
const { osLabel, arch: targetArch, isWindows } = resolveTargetPlatform(target);
const hostOsLabel = process.platform === "win32" ? "windows" : process.platform;
const isCrossTarget = Boolean(target && (osLabel !== hostOsLabel || targetArch !== process.arch));
const binExt = isWindows ? ".exe" : "";
const stageDir = join(REPO_ROOT, "dist", `${version}-${osLabel}-${targetArch}`);
const binDir = join(stageDir, "bin");
const libexecDir = join(stageDir, "libexec", "panedeck");
const cliRelPath = `bin/panedeck${binExt}`;
const serverRelPath = `libexec/panedeck/panedeck-server${binExt}`;
const hwRelPath = `libexec/panedeck/backend/native/panedeck-hw-bin${binExt}`;

const requiredPaths = [
  join(REPO_ROOT, "backend", "src", "index.ts"),
  join(REPO_ROOT, "backend", "data", "config.default.json"),
  join(REPO_ROOT, "profiles"),
  join(REPO_ROOT, "packaging"),
];

const missing = requiredPaths.filter((p) => !existsSync(p));
if (missing.length > 0) {
  console.error("Missing required source assets:", missing);
  process.exit(1);
}

const webDistSrc = join(REPO_ROOT, "web", "dist");
const hasWebDist = existsSync(webDistSrc);

const manifest = {
  ok: true,
  version,
  platform: osLabel,
  arch: targetArch,
  target: target ?? "native",
  dryRun,
  outputDir: `dist/${version}-${osLabel}-${targetArch}`,
  binaries: [cliRelPath, serverRelPath, hwRelPath],
  bundledAssets: [
    ...(hasWebDist ? ["libexec/panedeck/web/dist"] : []),
    "libexec/panedeck/profiles",
    "libexec/panedeck/config.default.json",
  ],
};

if (dryRun) {
  console.log(JSON.stringify(manifest, null, 2));
  process.exit(0);
}

if (!hasWebDist) {
  console.error("Missing required web/dist assets (run `bun run build:web` first):", webDistSrc);
  process.exit(1);
}

if (isCrossTarget && (!cliBinOverride || !hwBinOverride)) {
  console.error(
    `Refusing to bundle host (${hostOsLabel}-${process.arch}) native Rust binaries into cross-target ${osLabel}-${targetArch}. ` +
      `Pass --cli-bin <path> and --hw-bin <path> built for ${osLabel}-${targetArch}.`
  );
  process.exit(1);
}

const cliBinSrc = cliBinOverride ?? join(REPO_ROOT, "backend", "native", `panedeck-bin${binExt}`);
const hwBinSrc = hwBinOverride ?? join(REPO_ROOT, "backend", "native", `panedeck-hw-bin${binExt}`);
const missingNativeBins = [cliBinSrc, hwBinSrc].filter((p) => !existsSync(p));
if (missingNativeBins.length > 0) {
  console.error(
    "Missing required native binaries (run `bun run build:cli` first):",
    missingNativeBins
  );
  process.exit(1);
}

mkdirSync(binDir, { recursive: true });
mkdirSync(join(libexecDir, "backend", "native"), { recursive: true });

const serverOut = join(stageDir, serverRelPath);
const compileArgs = [
  "build",
  "--compile",
  join(REPO_ROOT, "backend", "src", "index.ts"),
  "--outfile",
  serverOut,
];
if (target) compileArgs.push(`--target=${target}`);

const res = spawnSync(process.execPath, compileArgs, { stdio: "inherit" });
if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

cpSync(cliBinSrc, join(stageDir, cliRelPath));
cpSync(hwBinSrc, join(stageDir, hwRelPath));

for (const [srcRel, dstRel] of [
  ["web/dist", "web/dist"],
  ["profiles", "profiles"],
  ["backend/data/config.default.json", "config.default.json"],
] as const) {
  const src = join(REPO_ROOT, srcRel);
  if (existsSync(src)) {
    cpSync(src, join(libexecDir, dstRel), { recursive: true });
  }
}

const sums: string[] = [];
for (const rel of [cliRelPath, serverRelPath, hwRelPath]) {
  const full = join(stageDir, rel);
  if (existsSync(full)) {
    const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
    sums.push(`${digest}  ${rel}`);
  }
}
writeFileSync(join(stageDir, "SHA256SUMS.txt"), sums.join("\n") + "\n", "utf8");
console.log(`Staged standalone PaneDeck bundle: ${stageDir}`);
