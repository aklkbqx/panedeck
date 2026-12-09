import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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

  it("enforces borderless tonal surfaces across all components and high-contrast ToggleSwitch ON state", () => {
    const borderlessTargets = [
      ...walkFiles(join(WEB_SRC, "components"), /\.tsx$/),
      join(WEB_SRC, "App.tsx"),
    ];
    const borderRe =
      /\bborder-(?:line|line-2|signal|lock-border|fault)\b|\bdivide-[xy]\b|\b[hw]-px\b[^\n]*\bbg-line\b|hover:\[--button-bg:|(?<!focus-visible:)(?<!focus:)\bring-[12]\b/;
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
    expect(css).not.toContain("--signal-border");
    expect(css).not.toContain("--lock-border");
    expect(css).not.toMatch(/--(?:modal|popover)-shadow:\s*0 0 0 1px/);

    const toggleSrc = readFileSync(join(WEB_SRC, "components", "ui", "ToggleSwitch.tsx"), "utf8");
    expect(toggleSrc).toContain("[--switch-thumb-offset:0px]");
    expect(toggleSrc).toContain("start-0");
    expect(toggleSrc).toContain("bg-signal-fg");
    expect(toggleSrc).not.toContain("!translate-x-");
    expect(toggleSrc).not.toContain("!m-0");
  });

  it("isolates /login from authenticated Console providers and never flashes ConsoleSkeleton before auth", () => {
    const appSrc = readFileSync(join(WEB_SRC, "App.tsx"), "utf8");
    expect(appSrc).toContain("<AppShellProviders>");
    expect(appSrc).not.toContain("<ConsoleProviders>");
    expect(appSrc).not.toContain("ConsoleTelemetryProvider");
    expect(appSrc).not.toContain("ConsoleControlsProvider");
    expect(appSrc).not.toContain("useConsoleTelemetry");
    expect(appSrc).not.toContain("useConsoleControls");
    expect(appSrc).not.toMatch(/authState\s*===\s*["']checking["'][\s\S]{0,160}<ConsoleSkeleton/);

    const authSurfaceFiles = [
      join(WEB_SRC, "components", "LockScreen.tsx"),
      ...walkFiles(join(WEB_SRC, "components", "auth"), /\.(ts|tsx)$/),
    ];
    const leakedConsoleHooks: string[] = [];
    for (const file of authSurfaceFiles) {
      const content = readFileSync(file, "utf8");
      if (/\b(?:useConsoleTelemetry|useConsoleControls|useConsoleActions)\b/.test(content)) {
        leakedConsoleHooks.push(file.slice(REPO_ROOT.length + 1));
      }
    }
    expect(leakedConsoleHooks).toEqual([]);
  });

  it("enforces strict CSP, zero-iframe, zero-blob-worker, zero-query-ticket & zero-OS-password invariants across Remote & Hosts views", () => {
    const requiredRemoteViews = [
      join(WEB_SRC, "components", "views", "RemoteView.tsx"),
      join(WEB_SRC, "components", "views", "HostsPowerCard.tsx"),
      join(WEB_SRC, "components", "views", "settings", "HostsRemoteSettingsCard.tsx"),
      ...walkFiles(join(WEB_SRC, "components", "remote"), /\.tsx$/),
      ...walkFiles(join(WEB_SRC, "lib", "remote"), /\.ts$/),
    ];
    expect(requiredRemoteViews.length).toBeGreaterThanOrEqual(6);

    const allSourceFiles = walkFiles(WEB_SRC, /\.(ts|tsx)$/);
    const violations: string[] = [];

    for (const file of allSourceFiles) {
      const rel = file.slice(REPO_ROOT.length + 1);
      const stripped = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");

      if (/<iframe[\s>]/i.test(stripped)) {
        violations.push(`${rel}: forbidden <iframe>`);
      }
      if (/new\s+Worker\s*\(\s*URL\.createObjectURL|new\s+Blob\s*\([\s\S]{0,160}Worker/i.test(stripped)) {
        violations.push(`${rel}: forbidden blob: Worker`);
      }
      if (/\bWebAssembly\b|wasm-unsafe-eval/i.test(stripped)) {
        violations.push(`${rel}: forbidden browser WASM`);
      }
      if (/\/api\/remote\/signal\?[^"'`]*(?:token|ticket)=/i.test(stripped)) {
        violations.push(`${rel}: forbidden query-string token/ticket on /api/remote/signal`);
      }
    }

    const hostSettingsSrc = readFileSync(
      join(WEB_SRC, "components", "views", "settings", "HostsRemoteSettingsCard.tsx"),
      "utf8"
    );
    const hostProfileSrc = readFileSync(
      join(WEB_SRC, "components", "views", "settings", "HostRemoteProfileSection.tsx"),
      "utf8"
    );
    for (const src of [hostSettingsSrc, hostProfileSrc]) {
      expect(src).not.toMatch(/type\s*=\s*["']password["']/i);
      expect(src).not.toContain("gatewayUrl");
    }

    // Verify all B4/B5 split Remote, Settings & GPU modules exist cleanly
    const expectedSplitModules = [
      "components/remote/RemoteModifierRail.tsx",
      "components/remote/RemoteViewPopover.tsx",
      "components/remote/RemoteKeyboardCapture.tsx",
      "components/remote/RemotePrecisionLoupe.tsx",
      "components/remote/RemoteMinimizedBar.tsx",
      "components/remote/RemoteDesktopCanvas.tsx",
      "components/remote/RemoteHostCard.tsx",
      "components/views/settings/HostRemoteProfileSection.tsx",
      "lib/api-types.ts",
      "lib/remote/remote-gpu-renderer.ts",
      "lib/remote/remote-signal-transport.ts",
      "hooks/useIosEdgeSwipeShield.ts",
    ];
    for (const relPath of expectedSplitModules) {
      expect(existsSync(join(WEB_SRC, relPath))).toBe(true);
    }

    // Verify WebGPU probe-before-getContext & submit-before-close Safari 26 safety invariants
    const gpuSrc = readFileSync(join(WEB_SRC, "lib", "remote", "remote-gpu-renderer.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const adapterProbeIdx = gpuSrc.indexOf("gpu.requestAdapter");
    const deviceProbeIdx = gpuSrc.indexOf("adapter.requestDevice");
    const getCtxWebGpuIdx = gpuSrc.indexOf('canvas.getContext("webgpu"');
    expect(adapterProbeIdx).toBeGreaterThan(-1);
    expect(deviceProbeIdx).toBeGreaterThan(adapterProbeIdx);
    expect(getCtxWebGpuIdx).toBeGreaterThan(deviceProbeIdx);
    expect(gpuSrc).toContain("device.queue.submit");

    const workerSrc = readFileSync(join(WEB_SRC, "lib", "remote", "remote-decode.worker.ts"), "utf8");
    expect(workerSrc).toContain("renderer.render(frame, crop)");
    expect(workerSrc).toMatch(/finally\s*\{[\s\S]{0,160}frame\.close\(\)/);

    expect(violations).toEqual([]);
  });

  it("validates PWA manifest.json shortcuts, ConsoleNavContext deep-link allowlist (zero tokens in URL), and Dark/Light optical stage CSS tokens", () => {
    // 1. PWA manifest.json shortcuts
    const manifest = JSON.parse(
      readFileSync(join(WEB_ROOT, "public", "manifest.json"), "utf8")
    ) as {
      shortcuts?: Array<{ name?: string; url?: string }>;
    };
    expect(Array.isArray(manifest.shortcuts)).toBe(true);
    const shortcutUrls = (manifest.shortcuts ?? []).map((s) => s.url ?? "");
    expect(shortcutUrls).toContain("./?view=remote");
    expect(shortcutUrls).toContain("./?view=remote&action=touchpad");
    expect(shortcutUrls).toContain("./?view=bridges");
    const allowedViews = new Set(["console", "remote", "bridges", "inspector", "logs", "security", "settings"]);
    for (const rawUrl of shortcutUrls) {
      expect(rawUrl.startsWith("./") || rawUrl.startsWith("/")).toBe(true);
      expect(rawUrl).not.toMatch(/token=|ticket=|password=|secret=/i);
      const parsed = new URL(rawUrl, "https://panedeck.local");
      const view = parsed.searchParams.get("view");
      const action = parsed.searchParams.get("action");
      if (view !== null) expect(allowedViews.has(view)).toBe(true);
      if (action !== null) {
        expect(view).toBe("remote");
        expect(action).toBe("touchpad");
      }
      for (const key of parsed.searchParams.keys()) {
        expect(key === "view" || key === "action").toBe(true);
      }
    }

    // 2. ConsoleNavContext deep-link allowlist & URL sanitization (zero tokens in URL)
    const navSrc = readFileSync(join(WEB_SRC, "state", "ConsoleNavContext.tsx"), "utf8");
    expect(navSrc).toContain("ALLOWED_VIEWS");
    expect(navSrc).toContain('view === "remote" && rawAction === "touchpad"');
    expect(navSrc).toContain("window.history.replaceState");
    expect(navSrc).toContain("new URLSearchParams()");
    expect(navSrc).not.toMatch(/searchParams\.get\(\s*["'](?:token|ticket|auth|pin)["']\s*\)/i);

    // 3. Dark Obsidian & Light Warm Braun Bone tokens + optical RemoteStage CSS cascade check
    const css = readFileSync(join(WEB_SRC, "styles.css"), "utf8");
    const darkBlockMatch = css.match(/\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/);
    const lightBlockMatch = css.match(/\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/);
    expect(darkBlockMatch).not.toBeNull();
    expect(lightBlockMatch).not.toBeNull();
    for (const token of ["--chassis:", "--well:", "--bay:", "--ink:", "--signal:", "--lock:", "--fault:", "--scrim:"]) {
      expect(darkBlockMatch![1]).toContain(token);
      expect(lightBlockMatch![1]).toContain(token);
    }

    const remoteStageRule = css.match(/\.remote-stage-surface\s*\{([\s\S]*?)\}/);
    expect(remoteStageRule).not.toBeNull();
    expect(remoteStageRule![1]).not.toMatch(/position\s*:\s*fixed/i);
    expect(remoteStageRule![1]).not.toMatch(/inset\s*:\s*0/i);
    expect(remoteStageRule![1]).not.toMatch(/background(?:-color)?\s*:/i);
    expect(css).toContain(".remote-dot-grid");

    const desktopCanvasSrc = readFileSync(
      join(WEB_SRC, "components", "remote", "RemoteDesktopCanvas.tsx"),
      "utf8"
    );
    expect(desktopCanvasSrc).toContain('data-theme="dark"');

    const touchpadSrc = readFileSync(
      join(WEB_SRC, "components", "remote", "RemoteTouchpadSurface.tsx"),
      "utf8"
    );
    expect(touchpadSrc).toContain("remote-dot-grid");
    expect(touchpadSrc).not.toContain('data-theme="dark"');
  });

  it("enforces unified ConfirmModal / ConfirmProvider invariants across critical Web UI actions with zero native dialogs", () => {
    const confirmModalSrc = readFileSync(join(WEB_SRC, "components", "ui", "ConfirmModal.tsx"), "utf8");
    expect(confirmModalSrc).toContain("<ModalShell");
    expect(confirmModalSrc).toContain('role="alertdialog"');
    expect(confirmModalSrc).toContain('zIndexClass="z-[100050]"');
    expect(confirmModalSrc).toContain('autoFocus={tone === "danger"}');

    const providersSrc = readFileSync(join(WEB_SRC, "state", "ConsoleProviders.tsx"), "utf8");
    expect(providersSrc).toContain("<ConfirmProvider>");
    const stateIndexSrc = readFileSync(join(WEB_SRC, "state", "index.ts"), "utf8");
    expect(stateIndexSrc).toContain("useConfirm");

    const criticalViews = [
      "hooks/useConsoleActions.ts",
      "components/views/HostsPowerCard.tsx",
      "components/remote/RemoteHostCard.tsx",
      "components/remote/RemoteFloatingBar.tsx",
      "components/remote/RemoteQuickDeckSheet.tsx",
      "components/security/SessionsSection.tsx",
      "components/security/PinSection.tsx",
      "components/security/PasskeySection.tsx",
      "components/PicturePanel.tsx",
      "components/ModeDeck.tsx",
      "components/inspector/RawVcpWorkbench.tsx",
      "components/views/BridgesView.tsx",
      "components/views/settings/PeerAndProfileCard.tsx",
      "components/views/settings/HostsRemoteSettingsCard.tsx",
      "components/views/settings/useSettingsForm.ts",
      "components/ActivityLogsPanel.tsx",
    ];
    for (const rel of criticalViews) {
      const src = readFileSync(join(WEB_SRC, rel), "utf8");
      expect(src).toContain("useConfirm");
    }

    const forbidden: string[] = [];
    for (const file of walkFiles(WEB_SRC, /\.(tsx?|jsx?)$/)) {
      const src = readFileSync(file, "utf8");
      if (/\bwindow\.(?:confirm|alert|prompt)\s*\(|<dialog\b/i.test(src)) {
        forbidden.push(file.slice(WEB_SRC.length + 1));
      }
    }
    expect(forbidden).toEqual([]);
  });

  it("enforces unified Split-Pane P brand mark across PaneDeckLogo.tsx and web/public icons", () => {
    const canonicalPaths = [
      "M 7.2 3.5 H 13.4 A 1.4 1.4 0 0 1 14.8 4.9 V 18.1 A 1.4 1.4 0 0 1 13.4 19.5 H 10.6 A 1.4 1.4 0 0 0 9.2 20.9 V 26.3 A 2.2 2.2 0 0 1 7.0 28.5 H 5.2 A 2.2 2.2 0 0 1 3 26.3 V 7.7 A 4.2 4.2 0 0 1 7.2 3.5 Z",
      "M 18.6 3.5 H 24.8 A 4.2 4.2 0 0 1 29 7.7 V 15.3 A 4.2 4.2 0 0 1 24.8 19.5 H 18.6 A 1.4 1.4 0 0 1 17.2 18.1 V 4.9 A 1.4 1.4 0 0 1 18.6 3.5 Z",
      "M 13.4 22.1 H 27.2 A 1.8 1.8 0 0 1 29 23.9 V 24.9 A 3.6 3.6 0 0 1 25.4 28.5 H 13.4 A 1.8 1.8 0 0 1 11.6 26.7 V 23.9 A 1.8 1.8 0 0 1 13.4 22.1 Z",
    ];

    const logoSrc = readFileSync(join(WEB_SRC, "components", "PaneDeckLogo.tsx"), "utf8");
    expect(logoSrc).toContain('viewBox="0 0 32 32"');
    expect(logoSrc).toContain("var(--ink)");
    expect(logoSrc).toContain("var(--signal)");
    expect(logoSrc).toContain("#CAA278");
    expect(logoSrc).toContain("#7E5731");
    for (const d of canonicalPaths) {
      expect(logoSrc).toContain(d);
    }

    const svgExpectations: Array<[string, string]> = [
      ["icon.svg", 'fill="#090A0C"'],
      ["icon-light.svg", 'fill="#FFFFFF"'],
      ["icon-mono.svg", 'fill="currentColor"'],
    ];
    for (const [file, requiredToken] of svgExpectations) {
      const svg = readFileSync(join(WEB_ROOT, "public", file), "utf8");
      expect(svg).toContain(requiredToken);
      for (const d of canonicalPaths) {
        expect(svg).toContain(d);
      }
    }

    const pngExpectations: Array<[string, number, number]> = [
      ["icon-192.png", 192, 192],
      ["icon-512.png", 512, 512],
      ["icon-maskable-512.png", 512, 512],
      ["apple-touch-icon.png", 180, 180],
    ];
    for (const [file, expectedW, expectedH] of pngExpectations) {
      const buf = readFileSync(join(WEB_ROOT, "public", file));
      expect(buf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(buf.readUInt32BE(16)).toBe(expectedW);
      expect(buf.readUInt32BE(20)).toBe(expectedH);
    }
  });

  it("exposes 1-click explicit host lock controls in KvmFocusControlBar aligned with split layout", () => {
    const barSrc = readFileSync(join(WEB_SRC, "components", "deck", "KvmFocusControlBar.tsx"), "utf8");
    expect(barSrc).toContain('onSetCursorLock("keep", h.key)');
    expect(barSrc).toContain('onSetCursorLock("auto", "current")');
    expect(barSrc).toContain('onSetCursorLock("on", hl.key)');
    expect(barSrc).toContain('onSetCursorLock("off", "current")');
    expect(barSrc).toContain("bridges.cursorLockHostAria");
    expect(barSrc).toContain("layout === \"mac-right\" ? [hostLockDefs[1]!, hostLockDefs[0]!] : hostLockDefs");
  });
});
