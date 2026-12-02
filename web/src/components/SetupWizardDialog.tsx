import { Loader2, Monitor, Plug, Tv } from "lucide-react";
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
import { ActionButton } from "./ui/Button";
import { ModalBody, ModalFooter, ModalHeader, ModalShell } from "./ui/ModalShell";
import { InspectorScanSkeleton, SetupProfilesSkeleton } from "./ui/Skeleton";
import { StatusChip } from "./ui/StatusChip";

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
 * - Zero scrollbar overlap: `.panedeck-scroll` + `pr-2` clearance on profile list
 * - Full skeleton loading while probing EDID & community profiles
 * - Borderless tonal radio selection across 3 local security tiers + opt-in modules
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
    <ModalShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClass="w-[min(940px,calc(100vw-24px))]"
    >
      <ModalHeader
        leading={<PaneDeckLogo size={36} split theme={theme} />}
        title={t("setup.title")}
        description={t("setup.subtitle")}
        closeLabel={t("setupWiz.close")}
      />

      <ModalBody className="px-5 py-5 sm:px-7 sm:py-6">
        <div className="grid grid-cols-1 gap-7 lg:grid-cols-[minmax(0,1.2fr)_minmax(310px,1fr)] lg:items-start">
          {/* Left Column: Detected Display Summary + Borderless Community Profiles List */}
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[26px] font-medium leading-[1.2] tracking-tight text-ink sm:text-[32px]">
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
                  <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[12px] text-signal">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>{t("setupWiz.scanning")}</span>
                  </span>
                )}
              </div>
              <p className="text-[13.5px] leading-[1.55] text-ink-2">
                {t("setupWiz.edidSub")}
              </p>
            </div>

            {/* Detected Display Card */}
            <div className="rounded-[14px] bg-well/85 p-4 text-ink">
              {loading ? (
                <InspectorScanSkeleton rows={4} />
              ) : (
                <div key={activeProf?.id ?? "default"} className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-start justify-between gap-2.5">
                    <div className="min-w-0">
                      <div className="truncate font-mono text-[12px] text-ink-3">
                        EDID {activeProf?.edidPnp ?? "AUTO"} · {activeProf?.aspectRatio ?? "Auto"}
                      </div>
                      <div className="mt-0.5 truncate text-[15px] font-medium text-ink">
                        {activeProf?.displayName ?? "Primary Display"}
                      </div>
                    </div>
                    <StatusChip
                      tone={
                        matched && activeProf?.id === matched.profile.id
                          ? "lock"
                          : activeProf?.verified
                            ? "signal"
                            : "neutral"
                      }
                      size="sm"
                    >
                      {matched && activeProf?.id === matched.profile.id
                        ? t("setupWiz.edidMatchedPct", { pct: matched.confidence })
                        : activeProf?.verified
                          ? t("setupWiz.communityVerified")
                          : t("setupWiz.cc0Profile")}
                    </StatusChip>
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    <div className="min-w-0 rounded-[10px] bg-bay/80 px-3 py-2">
                      <div className="text-[11px] text-ink-3">{t("setupWiz.inputsLabel")}</div>
                      <div className="mt-0.5 truncate font-mono text-[12px] text-ink">
                        {activeProf?.inputs?.length
                          ? activeProf.inputs.map((inp) => inp.label).join(" / ")
                          : t("setupWiz.standardMccs")}
                      </div>
                    </div>
                    <div className="min-w-0 rounded-[10px] bg-bay/80 px-3 py-2">
                      <div className="text-[11px] text-ink-3">{t("setupWiz.pbpLabel")}</div>
                      <div className="mt-0.5 truncate font-mono text-[12px] text-ink">
                        {activeProf?.pbpVcp
                          ? `${activeProf.pbpVcp} (${activeProf.pbpOnValue ?? "--"} / ${activeProf.pbpOffValue ?? 0})`
                          : t("setupWiz.notMapped")}
                      </div>
                    </div>
                    <div className="min-w-0 rounded-[10px] bg-bay/80 px-3 py-2">
                      <div className="text-[11px] text-ink-3">{t("setupWiz.swapLabel")}</div>
                      <div className="mt-0.5 truncate font-mono text-[12px] text-ink">
                        {activeProf?.pbpSwapVcp
                          ? `${activeProf.pbpSwapVcp}=${activeProf.pbpSwapValue ?? 1}`
                          : t("setupWiz.osdManual")}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Selectable Borderless Community Profiles List */}
            <div className="panedeck-scroll flex max-h-[248px] flex-col gap-1.5 overflow-y-auto pr-2">
              {loading ? (
                <SetupProfilesSkeleton />
              ) : (
                profiles.map((p) => {
                  const active = selectedProfile === p.id;
                  const isLan = p.transports.some((tr) => /webos|lan/i.test(tr));
                  return (
                    <button
                      key={p.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSelectedProfile(p.id)}
                      className={`tactile flex w-full cursor-pointer items-center justify-between gap-4 rounded-[10px] px-3 py-2.5 text-left transition-colors ${
                        active
                          ? "bg-bay shadow-(--specular) opacity-100"
                          : "bg-well/50 opacity-85 hover:bg-well hover:opacity-100"
                      }`}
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
                          <div className="truncate text-[14.5px] font-medium text-ink">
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

          {/* Right Column: 3-Tier Security + Modular Capabilities */}
          <div className="flex min-w-0 flex-col gap-5">
            <div className="flex flex-col gap-1">
              <h3 className="text-[19px] font-medium leading-[1.35] text-ink">
                {t("setup.securityHeading")}
              </h3>
              <p className="text-[13px] leading-[1.55] text-ink-3">
                {t("setupWiz.localOnlyNote")}
              </p>
            </div>

            <div
              role="radiogroup"
              aria-label={t("setup.securityHeading")}
              className="flex flex-col gap-2"
            >
              {tiers.map((item) => {
                const active = tier === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setTier(item.id)}
                    className={`tactile flex cursor-pointer items-center justify-between gap-3 rounded-[10px] px-4 py-3 text-left transition-colors ${
                      active
                        ? "bg-bay shadow-(--specular)"
                        : "bg-well/55 hover:bg-well"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-[14.5px] font-medium text-ink">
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
                  <ActionButton
                    key={chip.label}
                    variant={chip.active ? "signal-soft" : "well"}
                    size="sm"
                    aria-pressed={chip.active}
                    onClick={chip.toggle}
                    className={`min-h-[38px] w-full rounded-[10px] px-2 text-[12px] ${
                      chip.active ? "text-signal" : "text-ink-3 hover:text-ink"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        chip.active ? "bg-signal" : "bg-ink-4/50"
                      }`}
                    />
                    <span className="truncate">{chip.label}</span>
                  </ActionButton>
                ))}
              </div>
            </div>
          </div>
        </div>
      </ModalBody>

      <ModalFooter className="justify-between gap-2.5 px-5 sm:justify-end sm:px-7">
        <ActionButton
          variant="well"
          size="lg"
          onClick={() => {
            onOpenChange(false);
            onOpenInspector();
          }}
          className="h-11 px-5 text-[14px] text-ink"
        >
          {t("setup.teachBtn")}
        </ActionButton>
        <ActionButton
          variant="signal"
          size="lg"
          disabled={loading}
          loading={saving}
          onClick={handleSave}
          className="h-11 px-6 text-[14px]"
        >
          <span>{saving ? t("setupWiz.saving") : t("setup.saveBtn")}</span>
        </ActionButton>
      </ModalFooter>
    </ModalShell>
  );
}
