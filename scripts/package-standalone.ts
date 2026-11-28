import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_VERSION, REPO_ROOT } from "../backend/src/config";

function argVal(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const version = argVal("--version") ?? `v${APP_VERSION}`;
const target = argVal("--target");
const dryRun = process.argv.includes("--dry-run");
const isWindows = process.platform === "win32" || Boolean(target?.includes("windows"));
const osLabel = isWindows ? "windows" : process.platform;
const binExt = isWindows ? ".exe" : "";
const stageDir = join(REPO_ROOT, "dist", `${version}-${osLabel}-${process.arch}`);
const binDir = join(stageDir, "bin");
const libexecDir = join(stageDir, "libexec", "panedeck");
const cliRelPath = `bin/panedeck${binExt}`;
const serverRelPath = `libexec/panedeck/panedeck-server${binExt}`;
const hwRelPath = `libexec/panedeck/panedeck-hw${binExt}`;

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

const manifest = {
  ok: true,
  version,
  platform: osLabel,
  arch: process.arch,
  target: target ?? "native",
  dryRun,
  outputDir: `dist/${version}-${osLabel}-${process.arch}`,
  binaries: [cliRelPath, serverRelPath, hwRelPath],
  bundledAssets: [
    "libexec/panedeck/web/dist",
    "libexec/panedeck/profiles",
    "libexec/panedeck/config.default.json",
  ],
};

if (dryRun) {
  console.log(JSON.stringify(manifest, null, 2));
  process.exit(0);
}

mkdirSync(binDir, { recursive: true });
mkdirSync(libexecDir, { recursive: true });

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

const cliBinSrc = join(REPO_ROOT, "backend", "native", `panedeck-bin${binExt}`);
if (existsSync(cliBinSrc)) {
  cpSync(cliBinSrc, join(stageDir, cliRelPath));
}

const hwBinSrc = join(REPO_ROOT, "backend", "native", `panedeck-hw-bin${binExt}`);
if (existsSync(hwBinSrc)) {
  cpSync(hwBinSrc, join(stageDir, hwRelPath));
}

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
