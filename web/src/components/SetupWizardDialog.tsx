import * as Dialog from "@radix-ui/react-dialog";
import { Loader2, Monitor, Plug, Tv, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../i18n";
import {
  fetchProfiles,
  postSetupComplete,
  type MonitorProfile,
  type ProfileMatchResult,
  type PublicMonitorConfig,
  type SecurityTier,
} from "../lib/api";
import { PaneDeckLogo } from "./PaneDeckLogo";
import { InspectorScanSkeleton, SetupProfilesSkeleton } from "./ui/Skeleton";

interface SetupWizardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: PublicMonitorConfig | null;
  theme?: "dark" | "light";
  onSaved: (next: PublicMonitorConfig) => void;
  onOpenInspector: () => void;
}

/**
 * Screen 5 — First-Run Setup & Auto-Detect Wizard:
 * - Zero scrollbar overlap: `.panedeck-scroll` + generous `pr-3` clearance on profile list
 * - Full skeleton loading while probing EDID & community profiles
 * - Shared-spring active frame on 3-tier security selector & smooth EDID card transitions
 */
export function SetupWizardDialog({
  open,
  onOpenChange,
  config,
  theme,
  onSaved,
  onOpenInspector,
}: SetupWizardDialogProps) {
  const { t } = useI18n();
  const [profiles, setProfiles] = useState<MonitorProfile[]>([]);
  const [matched, setMatched] = useState<ProfileMatchResult | null>(null);
  const [detectedName, setDetectedName] = useState<string | null>(null);
  const [detectedCount, setDetectedCount] = useState<number>(1);
  const [selectedProfile, setSelectedProfile] = useState(config?.profileId ?? "generic-mccs");
  const [tier, setTier] = useState<SecurityTier>(config?.securityTier ?? "lan");
  const [modPbp, setModPbp] = useState<boolean>(config?.modules?.pbp ?? true);
  const [modKvm, setModKvm] = useState<boolean>(config?.modules?.kvm ?? true);
  const [modAudio, setModAudio] = useState<boolean>(config?.modules?.audio ?? true);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const configRef = useRef(config);
  configRef.current = config;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const cfg = configRef.current;
    setTier(cfg?.securityTier ?? "lan");
    setModPbp(cfg?.modules?.pbp ?? true);
    setModKvm(cfg?.modules?.kvm ?? true);
    setModAudio(cfg?.modules?.audio ?? true);
    setLoading(true);
    void fetchProfiles().then((res) => {
      if (cancelled) return;
      setLoading(false);
      if (res.ok) {
        setProfiles(res.profiles ?? []);
        if (res.display) {
          const cleanName =
            res.display.name && !/^spdisplays_/i.test(res.display.name.trim())
              ? res.display.name.trim()
              : null;
          setDetectedName(cleanName);
          setDetectedCount(Math.max(1, res.display.physicalCount || 1));
        }
        if (res.matched) {
          setMatched(res.matched);
          setSelectedProfile(
            cfg?.profileId && cfg.profileId !== "generic-mccs"
              ? cfg.profileId
              : res.matched.profile.id
          );
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    const res = await postSetupComplete({
      securityTier: tier,
      profileId: selectedProfile,
      applyProfile: true,
      modules: {
        pbp: modPbp,
        kvm: modKvm,
        audio: modAudio,
      },
    });
    setSaving(false);
    if (res.ok && res.config) {
      toast.success(t("setupWiz.saved"));
      onSaved(res.config);
      onOpenChange(false);
    } else {
      toast.error(res.error ?? "setup_save_failed");
    }
  };

  const tiers: Array<{ id: SecurityTier; title: string; desc: string; badge: string }> = [
    {
      id: "localhost",
      title: t("setup.tierLocal"),
      desc: t("setup.tierLocalDesc"),
      badge: "127.0.0.1",
    },
    {
      id: "lan",
      title: t("setup.tierLan"),
      desc: t("setup.tierLanDesc"),
      badge: t("setupWiz.recommended"),
    },
    {
      id: "tunnel",
      title: t("setup.tierTunnel"),
      desc: t("setup.tierTunnelDesc"),
      badge: t("setupWiz.strict"),
    },
  ];

  const activeProf = profiles.find((p) => p.id === selectedProfile) ?? matched?.profile ?? null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-overlay fixed inset-0 z-50 bg-(--overlay) backdrop-blur-[6px]" />
        <Dialog.Content
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="modal-panel modal-surface safe-modal-panel fixed left-1/2 z-50 flex w-[min(1220px,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[20px] bg-chassis text-ink focus:outline-none"
        >
          {/* Exact 64px Hairline Header */}
          <div className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-line/70 bg-chassis px-4 sm:px-6 lg:px-8 xl:px-10">
            <div className="flex min-w-0 items-center gap-3">
              <PaneDeckLogo size={36} split theme={theme} />
              <div className="min-w-0">
                <Dialog.Title className="truncate text-[15px] font-medium leading-[1.4] text-ink">
                  {t("setup.title")}
                </Dialog.Title>
                <Dialog.Description className="truncate text-[12px] leading-[1.5] text-ink-3">
                  {t("setup.subtitle")}
                </Dialog.Description>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              <span className="hidden font-mono text-[12px] font-medium text-signal sm:inline">
                {t("setupWiz.headerSub")}
              </span>
              <Dialog.Close
                aria-label={t("setupWiz.close")}
                className="tactile inline-flex h-10 w-10 items-center justify-center rounded-[10px] bg-well/70 text-ink-3 hover:bg-keycap-hover hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 lg:h-8 lg:w-8"
              >
                <X className="h-4 w-4" />
              </Dialog.Close>
            </div>
          </div>

          {/* Scrollable Body with panedeck-scroll + right breathing room */}
          <div className="panedeck-scroll min-h-0 flex-1 overflow-y-auto">
            <div className="grid grid-cols-1 gap-6 px-4 py-4 sm:px-6 sm:py-5 lg:grid-cols-[minmax(0,1.29fr)_1px_minmax(320px,1fr)] lg:items-start lg:gap-0 lg:px-8 xl:px-10">
              {/* Left Column: Discovery Pipeline + Hairline Profile List */}
              <div className="flex min-w-0 flex-col gap-4 lg:pr-6 xl:pr-8">
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-[28px] font-medium leading-[1.25] tracking-tight text-ink sm:text-[34px] lg:text-[38px] xl:text-[42px]">
                      {loading
                        ? t("setupWiz.detecting")
                        : detectedName
                          ? detectedName
                          : t("setupWiz.detectedSummary", {
                              displays: detectedCount,
                              profiles: profiles.length,
                            })}
                    </h2>
                    {loading && (
                      <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-signal">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>{t("setupWiz.scanning")}</span>
                      </span>
                    )}
                  </div>
                  <p className="text-[14px] leading-[1.6] text-ink-2 sm:text-[15px]">
                    {t("setupWiz.edidSub")}
                  </p>
                </div>

                {/* 3-Stage Discovery Pipeline Schematic (borderless tonal grouping) */}
                <div className="rounded-[14px] bg-well/80 p-3.5 text-ink">
                  <div className="grid grid-cols-1 items-center gap-2.5 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.15fr)] xl:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.15fr)_auto_minmax(0,1fr)]">
                    {/* Stage 1: Transport Probe */}
                    <div className="flex min-w-0 flex-col gap-2">
                      <div className="font-mono text-[9.5px] tracking-[0.06em] text-ink-3">
                        1. TRANSPORT PROBE
                      </div>
                      {[
                        { dotClass: "bg-signal", name: "Native DDC/CI", sub: "IOAVService · panedeck-hw" },
                        { dotClass: "bg-lock", name: "CoreGraphics & USB", sub: "Display · Mirror · ioreg" },
                        { dotClass: "bg-info", name: "Peer HTTP Relay", sub: "LAN DDC Fallback" },
                      ].map((tr) => (
                        <div key={tr.name} className="min-w-0 rounded-[8px] bg-bay px-2.5 py-1.5">
                          <div className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-ink">
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${tr.dotClass} ${
                                loading ? "status-pulse" : ""
                              }`}
                            />
                            <span className="truncate">{tr.name}</span>
                          </div>
                          <div className="truncate pl-3 font-mono text-[9px] text-ink-3">
                            {tr.sub}
                          </div>
                        </div>
                      ))}
                    </div>

                    <span className="hidden font-mono text-sm text-signal sm:inline">→</span>

                    {/* Stage 2: EDID + YAML Match */}
                    <div className="flex min-w-0 flex-col gap-1.5">
                      <div className="font-mono text-[9.5px] tracking-[0.06em] text-signal">
                        2. EDID + YAML MATCH
                      </div>
                      <div className="min-w-0 rounded-[10px] border border-signal/70 bg-bay p-3 font-mono text-[10px] leading-[1.7]">
                        {loading ? (
                          <InspectorScanSkeleton rows={4} />
                        ) : (
                          <div key={activeProf?.id ?? "default"} className="view-enter-up">
                            <div className="truncate font-medium text-ink">
                              EDID: {activeProf?.edidPnp ?? "AUTO"}
                            </div>
                            <div className="truncate text-signal">
                              {activeProf?.displayName ?? "Primary Display"} ·{" "}
                              {activeProf?.aspectRatio ?? "Auto"}
                            </div>
                            <div className="mt-1 truncate text-ink-3">
                              Inputs:{" "}
                              {activeProf?.inputs?.length
                                ? activeProf.inputs.map((inp) => inp.label).join(" / ")
                                : "Standard MCCS"}
                            </div>
                            <div className="truncate text-ink-3">
                              PBP:{" "}
                              {activeProf?.pbpVcp
                                ? `${activeProf.pbpVcp} (${activeProf.pbpOnValue ?? "--"} / ${activeProf.pbpOffValue ?? 0})`
                                : "Not mapped"}
                            </div>
                            <div className="truncate text-ink-3">
                              Swap:{" "}
                              {activeProf?.pbpSwapVcp
                                ? `${activeProf.pbpSwapVcp}=${activeProf.pbpSwapValue ?? 1}`
                                : "OSD / Manual"}
                            </div>
                            <div className="mt-2 truncate rounded-[6px] bg-lock-dim py-1 text-center text-[10px] text-lock">
                              {matched && activeProf?.id === matched.profile.id
                                ? `${matched.confidence}% EDID Matched`
                                : activeProf?.verified
                                  ? "Community Verified (CC0)"
                                  : "CC0 Profile"}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>

                    <span className="hidden font-mono text-sm text-lock xl:inline">→</span>

                    {/* Stage 3: Bridges & Relay */}
                    <div className="flex min-w-0 flex-col gap-2 sm:col-span-3 xl:col-span-1">
                      <div className="font-mono text-[9.5px] tracking-[0.06em] text-lock">
                        3. BRIDGES &amp; RELAY
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-1">
                        <div className="min-w-0 rounded-[8px] bg-bay p-2.5 font-mono text-[10px]">
                          <div className="flex items-center gap-1.5 font-medium text-ink">
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-lock" />
                            <span className="truncate">Deskflow TLS KVM</span>
                          </div>
                          <div className="mt-1 text-[9px] text-ink-3">
                            Cross-screen cursor &amp; 48 kHz PCM audio
                          </div>
                        </div>
                        <div className="min-w-0 rounded-[8px] bg-bay p-2.5 font-mono text-[10px]">
                          <div className="flex items-center gap-1.5 font-medium text-ink">
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-signal" />
                            <span className="truncate">Peer HTTP Relay</span>
                          </div>
                          <div className="mt-1 text-[9px] text-ink-3">
                            Private LAN DDC &amp; Rust VCP blocklist
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="mt-2.5 truncate rounded-[7px] bg-chassis px-3 py-1.5 font-mono text-[10px] text-ink-3">
                    {activeProf
                      ? `Profile: ${activeProf.displayName} (${activeProf.transports.join(", ")}) · ${profiles.length} CC0 profiles loaded`
                      : `${profiles.length} CC0 community profiles available`}
                  </div>
                </div>

                {/* Selectable Hairline Community Profiles List — panedeck-scroll + generous pr-3 clearance */}
                <div className="panedeck-scroll flex max-h-[224px] flex-col overflow-y-auto pr-3">
                  {loading ? (
                    <SetupProfilesSkeleton />
                  ) : (
                    profiles.map((p, i) => {
                      const active = selectedProfile === p.id;
                      const isLan = p.transports.some((tr) => /webos|lan/i.test(tr));
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => setSelectedProfile(p.id)}
                          className={`tactile flex w-full items-center justify-between gap-4 rounded-[10px] px-2.5 py-3 text-left ${
                            active
                              ? "bg-well/90 opacity-100"
                              : "opacity-85 hover:bg-well/45 hover:opacity-100"
                          } ${i < profiles.length - 1 && !active ? "border-b border-line/65 rounded-b-none" : ""}`}
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            {isLan ? (
                              <Tv className="h-[18px] w-[18px] shrink-0 text-info" />
                            ) : active ? (
                              <Monitor className="h-[18px] w-[18px] shrink-0 text-signal" />
                            ) : (
                              <Plug className="h-[18px] w-[18px] shrink-0 text-lock" />
                            )}
                            <div className="min-w-0">
                              <div className="truncate text-[15px] font-medium text-ink">
                                {p.displayName} ({p.aspectRatio})
                              </div>
                              <div className="truncate font-mono text-[12px] text-ink-3">
                                EDID {p.edidPnp} · {p.transports.join(" · ")}
                              </div>
                            </div>
                          </div>
                          <span
                            className={`shrink-0 pr-1 font-mono text-[12px] font-medium ${
                              active ? "text-lock" : isLan ? "text-info" : "text-signal"
                            }`}
                          >
                            {active
                              ? t("setupWiz.selected")
                              : p.verified
                                ? t("setupWiz.verified")
                                : "CC0"}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Crisp 1px Vertical Rule */}
              <div
                className="hidden min-h-[420px] w-px self-stretch bg-line lg:block"
                aria-hidden="true"
              />

              {/* Right Column: 3-Tier Security + Cross-Platform Install Cmds + 2 Equal 48px CTAs */}
              <div className="flex min-w-0 flex-col gap-4 lg:pl-6 xl:pl-8">
                <div className="flex flex-col gap-1">
                  <h3 className="text-[20px] font-medium leading-[1.4] text-ink">
                    {t("setup.securityHeading")}
                  </h3>
                  <p className="text-[13px] leading-[1.6] text-ink-3">
                    {t("setupWiz.localOnlyNote")}
                  </p>
                </div>

                <div className="flex flex-col gap-2">
                  {tiers.map((item) => {
                    const active = tier === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setTier(item.id)}
                        className={`tactile flex items-center justify-between gap-3 rounded-[10px] border px-4 py-3 text-left ${
                          active
                            ? "border-signal bg-bay shadow-xs"
                            : "border-transparent bg-well/55 hover:bg-well"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-[15px] font-medium text-ink">
                            {active && <span className="h-2 w-2 shrink-0 rounded-full bg-signal" />}
                            <span className="truncate">{item.title}</span>
                          </div>
                          <div className="mt-0.5 text-[12px] text-ink-3">{item.desc}</div>
                        </div>
                        <span
                          className={`shrink-0 font-mono text-[12px] ${
                            active ? "font-medium text-signal" : "text-ink-3"
                          }`}
                        >
                          {active ? t("setupWiz.selected") : item.badge}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="h-px w-full bg-line" />

                <div className="flex flex-col gap-2">
                  <span className="text-[13px] font-medium text-ink-2">
                    {t("modules.sectionTitle")}
                  </span>
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { label: "Split PBP", active: modPbp, toggle: () => setModPbp((v) => !v) },
                      { label: "LAN KVM", active: modKvm, toggle: () => setModKvm((v) => !v) },
                      { label: "Audio", active: modAudio, toggle: () => setModAudio((v) => !v) },
                    ].map((chip) => (
                      <button
                        key={chip.label}
                        type="button"
                        aria-pressed={chip.active}
                        onClick={chip.toggle}
                        className={`tactile inline-flex h-9 items-center justify-center gap-1.5 rounded-[8px] border px-2 text-[12px] font-medium ${
                          chip.active
                            ? "border-signal bg-bay text-ink"
                            : "border-transparent bg-well/60 text-ink-3 hover:text-ink"
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            chip.active ? "bg-signal" : "bg-ink-4"
                          }`}
                        />
                        <span className="truncate">{chip.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <span className="text-[13px] font-medium text-ink-2">{t("setup.installHint")}</span>
                  <div className="rounded-[12px] bg-well p-4 font-mono text-[12px] leading-[1.75]">
                    <div className="select-all font-medium text-ink">
                      panedeck open · {t("setupWiz.cmdOpen")}
                    </div>
                    <div className="select-all text-ink-2">
                      panedeck pair · {t("setupWiz.cmdPair")}
                    </div>
                    <div className="select-all text-ink-2">
                      panedeck doctor · {t("setupWiz.cmdDoctor")}
                    </div>
                  </div>
                  <p className="text-[11px] leading-[1.5] text-ink-3">
                    {t("signin.sourceFallbackNote")}
                  </p>
                </div>

                {/* 2 Equal 48px Bottom CTAs (stacked on narrow mobile) */}
                <div className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-2">
                  <button
                    type="button"
                    disabled={saving || loading}
                    aria-busy={saving || undefined}
                    onClick={handleSave}
                    className="tactile inline-flex h-12 items-center justify-center gap-2 rounded-[10px] bg-signal px-4 text-[15px] font-semibold text-signal-fg hover:opacity-92 disabled:opacity-50"
                  >
                    {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                    <span>
                      {saving
                        ? t("setupWiz.saving")
                        : t("setup.saveBtn")}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenInspector();
                    }}
                    className="tactile inline-flex h-12 items-center justify-center rounded-[10px] bg-well px-4 text-[15px] font-medium text-ink hover:bg-keycap-hover"
                  >
                    {t("setup.teachBtn")}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
