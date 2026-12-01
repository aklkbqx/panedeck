import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const WEB_ROOT = join(REPO_ROOT, "web");
const WEB_SRC = join(WEB_ROOT, "src");

function walkFiles(dir: string, extRe: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "dist-demo") {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, extRe));
    } else if (extRe.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("Web UI HeroUI v3, CSP & No-Built-in-Widgets Invariants", () => {
  it("removes all direct @radix-ui/* dependencies and source imports from web/", () => {
    const pkgRaw = readFileSync(join(WEB_ROOT, "package.json"), "utf8");
    expect(pkgRaw).not.toContain("@radix-ui/");
    expect(pkgRaw).toContain("@heroui/react");
    expect(pkgRaw).toContain("@heroui/styles");

    const sourceFiles = walkFiles(WEB_SRC, /\.(ts|tsx|css)$/);
    const radixImports: string[] = [];
    for (const file of sourceFiles) {
      const content = readFileSync(file, "utf8");
      if (content.includes("@radix-ui/")) {
        radixImports.push(file);
      }
    }
    expect(radixImports).toEqual([]);
  });

  it("ui_no_builtin_html_widgets: bans native browser form/popup widgets across web/src/", () => {
    const tsxFiles = walkFiles(WEB_SRC, /\.tsx$/);
    const bannedPatterns: Array<{ name: string; re: RegExp }> = [
      { name: "<select>", re: /<select[\s>]/ },
      { name: "<datalist>", re: /<datalist[\s>]/ },
      { name: "<details>", re: /<details[\s>]/ },
      { name: "<summary>", re: /<summary[\s>]/ },
      { name: "<dialog>", re: /<dialog[\s>]/ },
      { name: "<progress>", re: /<progress[\s>]/ },
      { name: "<meter>", re: /<meter[\s>]/ },
      { name: "raw <input> outside ui/", re: /<input[\s>]/ },
      { name: "window.alert/confirm/prompt", re: /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/ },
    ];

    const violations: string[] = [];
    for (const file of tsxFiles) {
      const rel = file.slice(REPO_ROOT.length + 1);
      const content = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      for (const { name, re } of bannedPatterns) {
        if (name.includes("outside ui/") && rel.startsWith("web/src/components/ui/")) continue;
        if (re.test(content)) {
          violations.push(`${rel}: ${name}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps web/index.html strict-CSP compliant (zero inline <script>) and separates --scrim from HeroUI --overlay", () => {
    const html = readFileSync(join(WEB_ROOT, "index.html"), "utf8");
    // Match any <script> tag that does NOT have a src= attribute
    const inlineScripts = [...html.matchAll(/<script\b([^>]*)>/gi)].filter(
      (m) => !/\bsrc\s*=/.test(m[1] ?? "")
    );
    expect(inlineScripts.length).toBe(0);
    expect(html).toContain('data-theme="dark"');

    const css = readFileSync(join(WEB_SRC, "styles.css"), "utf8");
    expect(css).toContain("--scrim:");
    expect(css).toContain("--overlay: var(--bay);");
    expect(css).toContain("--backdrop: var(--scrim);");

    const tsxFiles = walkFiles(WEB_SRC, /\.tsx$/);
    const staleOverlayBackdrop = tsxFiles.filter((f) =>
      readFileSync(f, "utf8").includes("bg-(--overlay)")
    );
    expect(staleOverlayBackdrop).toEqual([]);
  });

  it("mounts exactly one Sonner <Toaster> across web/src/", () => {
    const tsxFiles = walkFiles(WEB_SRC, /\.tsx$/);
    let toasterCount = 0;
    for (const file of tsxFiles) {
      const matches = readFileSync(file, "utf8").match(/<Toaster\b/g);
      if (matches) toasterCount += matches.length;
    }
    expect(toasterCount).toBe(1);
  });

  it("enforces borderless tonal surfaces on primary console views and high-contrast ToggleSwitch ON state", () => {
    const borderlessTargets = [
      ...walkFiles(join(WEB_SRC, "components", "stage"), /\.tsx$/),
      ...walkFiles(join(WEB_SRC, "components", "deck"), /\.tsx$/),
      join(WEB_SRC, "components", "shell", "ConsoleView.tsx"),
      join(WEB_SRC, "components", "PicturePanel.tsx"),
      join(WEB_SRC, "components", "ui", "StatusChip.tsx"),
    ];
    const borderRe = /\bborder-(?:line|line-2|signal|lock-border|fault)\b/;
    const violations: string[] = [];
    for (const file of borderlessTargets) {
      const content = readFileSync(file, "utf8");
      if (borderRe.test(content)) {
        violations.push(file.slice(REPO_ROOT.length + 1));
      }
    }
    expect(violations).toEqual([]);

    const css = readFileSync(join(WEB_SRC, "styles.css"), "utf8");
    expect(css).not.toContain("--switch-on: var(--ink);");
    const toggleSrc = readFileSync(join(WEB_SRC, "components", "ui", "ToggleSwitch.tsx"), "utf8");
    expect(toggleSrc).toContain("!bg-signal-fg");
    expect(toggleSrc).toContain("!m-0");
  });
});
