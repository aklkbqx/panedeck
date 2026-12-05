import { ShieldCheck } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useI18n } from "../../../i18n";
import type { HostRemoteConfig, RemoteProvider } from "../../../lib/api";
import { COLLAPSE_TRANSITION } from "../../../lib/motion";
import { AlertBanner } from "../../ui/AlertBanner";
import { FieldInput } from "../../ui/FieldPrimitives";
import { SelectField, type SelectOption } from "../../ui/SelectField";
import { StatusChip } from "../../ui/StatusChip";
import { SettingToggleRow } from "../../ui/ToggleSwitch";
import { defaultRemotePortForProvider, isValidRemotePort, type HostDraft } from "./settingsPayload";
import type { SettingsFormHandle } from "./useSettingsForm";

const FPS_OPTIONS: SelectOption[] = [
  { value: "30", label: "30 FPS" },
  { value: "60", label: "60 FPS" },
  { value: "90", label: "90 FPS" },
  { value: "120", label: "120 FPS" },
];

/**
 * Per-host Remote Streaming profile fields (provider, port, codec/FPS/bitrate caps,
 * Virtual Display auto-fit, physical monitor dimming, audio forwarding, and read-only TOFU pin).
 */
export function HostRemoteProfileSection({
  host,
  form,
  providerOptions,
}: {
  host: HostDraft;
  form: SettingsFormHandle;
  providerOptions: SelectOption[];
}) {
  const { t } = useI18n();
  const codecOptions: SelectOption[] = [
    { value: "auto", label: t("remote.qualityAuto") },
    { value: "hevc", label: "HEVC / H.265" },
    { value: "h264", label: "H.264" },
    { value: "av1", label: "AV1 (HW)" },
  ];
  const bitrateOptions: SelectOption[] = [
    { value: "", label: t("hosts.bitrateAuto") },
    { value: "4000", label: "4 Mbps (5G)" },
    { value: "8000", label: "8 Mbps" },
    { value: "20000", label: "20 Mbps (LAN)" },
    { value: "40000", label: "40 Mbps" },
  ];
  const patchRemote = (patch: Partial<HostDraft["remote"]>) =>
    form.updateHostDraft(host.id, (p) => ({
      ...p,
      remoteCustomized: true,
      remote: { ...p.remote, ...patch },
    }));

  return (
    <div className="flex flex-col gap-2.5 rounded-[10px] bg-well/65 p-3">
      <div className="text-[12px] font-semibold text-signal">{t("hosts.remoteSectionTitle")}</div>
      <SettingToggleRow
        title={t("hosts.remoteEnable")}
        description={t("hosts.remoteEnableDesc")}
        checked={host.remote.enabled}
        onCheckedChange={(enabled) => patchRemote({ enabled })}
        tone="signal"
      />
      <AnimatePresence initial={false}>
        {host.remote.enabled && (
          <motion.div
            key="host-remote-fields"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={COLLAPSE_TRANSITION}
            className="overflow-hidden"
          >
            <div className="flex flex-col gap-3 pt-1">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <SelectField
                  label={t("hosts.remoteProvider")}
                  value={host.remote.provider}
                  onValueChange={(v) => {
                    const nextProv = v as RemoteProvider;
                    const prevDef = defaultRemotePortForProvider(host.remote.provider);
                    const nextPort =
                      !host.remote.port || host.remote.port === prevDef
                        ? defaultRemotePortForProvider(nextProv)
                        : host.remote.port;
                    patchRemote({ provider: nextProv, port: nextPort });
                  }}
                  options={providerOptions}
                />
                <FieldInput
                  label={t("hosts.remotePort")}
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={5}
                  mono
                  value={host.remote.port}
                  onChange={(e) =>
                    patchRemote({ port: e.target.value.replace(/\D/g, "").slice(0, 5) })
                  }
                  placeholder="47984"
                />
              </div>
              {!isValidRemotePort(host.remote.port, host.remote.enabled) && (
                <AlertBanner tone="fault" title={t("hosts.invalidRemotePort")} />
              )}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <SelectField
                  label={t("hosts.preferredCodec")}
                  value={host.remote.preferredCodec}
                  onValueChange={(v) =>
                    patchRemote({
                      preferredCodec: v as NonNullable<HostRemoteConfig["preferredCodec"]>,
                    })
                  }
                  options={codecOptions}
                />
                <SelectField
                  label={t("hosts.maxFps")}
                  value={String(host.remote.maxFps)}
                  onValueChange={(v) =>
                    patchRemote({
                      maxFps: Number.parseInt(v, 10) as NonNullable<HostRemoteConfig["maxFps"]>,
                    })
                  }
                  options={FPS_OPTIONS}
                />
                <SelectField
                  label={t("hosts.maxBitrate")}
                  value={host.remote.maxBitrateKbps}
                  onValueChange={(maxBitrateKbps) => patchRemote({ maxBitrateKbps })}
                  options={bitrateOptions}
                />
              </div>
              <SettingToggleRow
                title={t("hosts.virtualDisplay")}
                description={t("hosts.virtualDisplayDesc")}
                checked={host.remote.virtualDisplay}
                onCheckedChange={(virtualDisplay) => patchRemote({ virtualDisplay })}
                tone="signal"
              />
              <SettingToggleRow
                title={t("hosts.dimPhysicalMonitor")}
                description={t("hosts.dimPhysicalMonitorDesc")}
                checked={host.remote.dimPhysicalMonitor}
                onCheckedChange={(dimPhysicalMonitor) => patchRemote({ dimPhysicalMonitor })}
                tone="signal"
              />
              <SettingToggleRow
                title={t("hosts.audioEnabled")}
                description={t("hosts.audioEnabledDesc")}
                checked={host.remote.audioEnabled}
                onCheckedChange={(audioEnabled) => patchRemote({ audioEnabled })}
                tone="lock"
              />
              <div className="flex flex-col gap-1.5 rounded-[9px] bg-chassis/60 px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-ink-2">
                    <ShieldCheck className="h-3.5 w-3.5 text-lock" />
                    <span>{t("hosts.tofuPinLabel")}</span>
                  </span>
                  <StatusChip
                    tone={host.remote.certFingerprintSha256 ? "lock" : "neutral"}
                    size="xs"
                  >
                    {host.remote.certFingerprintSha256
                      ? `${host.remote.certFingerprintSha256.slice(0, 12)}…`
                      : t("hosts.tofuUnpinned")}
                  </StatusChip>
                </div>
                <p className="text-[11px] leading-[1.45] text-ink-3">
                  {t("hosts.securityBoundaryHint")}
                </p>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
