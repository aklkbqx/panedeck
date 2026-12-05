import { Plus, Radar, Server, Trash2 } from "lucide-react";
import { useI18n, type MessageKey } from "../../../i18n";
import type { HostNode, HostPowerCapability } from "../../../lib/api";
import { useConfirm } from "../../../state";
import { AlertBanner } from "../../ui/AlertBanner";
import { ActionButton } from "../../ui/Button";
import { CollapsibleRow, FieldInput, SettingSection } from "../../ui/FieldPrimitives";
import { SelectField, type SelectOption } from "../../ui/SelectField";
import { StatusChip } from "../../ui/StatusChip";
import { SettingToggleRow } from "../../ui/ToggleSwitch";
import { HostRemoteProfileSection } from "./HostRemoteProfileSection";
import {
  isValidDirectedBroadcastIpv4,
  isValidHostIpOrMdns,
  isValidRelayUrl,
  isValidWakeProbePortsRaw,
  normalizeMacOrNull,
  type HostDraft,
} from "./settingsPayload";
import type { SettingsFormHandle } from "./useSettingsForm";

const CAPABILITY_ITEMS: ReadonlyArray<{ cap: HostPowerCapability; labelKey: MessageKey }> = [
  { cap: "wol", labelKey: "hosts.capWol" },
  { cap: "lock", labelKey: "hosts.capLock" },
  { cap: "sleep", labelKey: "hosts.capSleep" },
  { cap: "reboot", labelKey: "hosts.capReboot" },
  { cap: "shutdown", labelKey: "hosts.capShutdown" },
  { cap: "touchpad", labelKey: "hosts.capTouchpad" },
  { cap: "remote", labelKey: "hosts.capRemote" },
];

const OS_OPTIONS: SelectOption[] = [
  { value: "windows", label: "Windows" },
  { value: "macos", label: "macOS" },
  { value: "linux", label: "Linux" },
  { value: "console", label: "Console" },
  { value: "unknown", label: "Other" },
];

const WOL_PORT_OPTIONS: SelectOption[] = [
  { value: "9", label: "UDP :9" },
  { value: "7", label: "UDP :7" },
];

function HostWolNetworkFields({
  host,
  allHosts,
  form,
  patchHost,
}: {
  host: HostDraft;
  allHosts: HostDraft[];
  form: SettingsFormHandle;
  patchHost: (patch: Partial<HostDraft>) => void;
}) {
  const { t } = useI18n();
  const relayOptions: SelectOption[] = [
    { value: "", label: t("hosts.wolRelayAuto") },
    ...allHosts
      .filter((other) => other.id !== host.id)
      .map((other) => ({ value: other.id, label: other.label || other.id })),
  ];
  const macValid = !host.wolMac.trim() || normalizeMacOrNull(host.wolMac) !== null;
  const broadcastValid = isValidDirectedBroadcastIpv4(host.broadcastIp);
  const detecting = form.detectingMacHostId === host.id;

  return (
    <>
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <FieldInput
              label={t("hosts.wolMac")}
              mono
              value={host.wolMac}
              onChange={(e) => patchHost({ wolMac: e.target.value })}
              placeholder="AA:BB:CC:DD:EE:FF"
            />
          </div>
          <ActionButton
            variant="bay"
            size="md"
            loading={detecting}
            disabled={form.saving}
            onClick={() => void form.handleDetectHostMac(host.id)}
            className="min-h-[44px] shrink-0 px-3 text-[12.5px] sm:min-h-[40px]"
          >
            {!detecting && <Radar className="h-3.5 w-3.5 text-signal" />}
            <span>{detecting ? t("hosts.detectingMac") : t("hosts.detectMac")}</span>
          </ActionButton>
        </div>
        {!macValid && <AlertBanner tone="fault" title={t("hosts.invalidMac")} />}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <FieldInput
            label={t("hosts.broadcastIp")}
            mono
            value={host.broadcastIp}
            onChange={(e) => patchHost({ broadcastIp: e.target.value })}
            placeholder="192.168.1.255"
          />
        </div>
        <SelectField
          label={t("hosts.wolPort")}
          value={String(host.wolPort)}
          onValueChange={(v) => patchHost({ wolPort: v === "7" ? 7 : 9 })}
          options={WOL_PORT_OPTIONS}
        />
      </div>
      {!broadcastValid && <AlertBanner tone="fault" title={t("hosts.invalidBroadcast")} />}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <FieldInput
          label={t("hosts.wakeProbePorts")}
          mono
          value={host.wakeProbePortsRaw}
          onChange={(e) => patchHost({ wakeProbePortsRaw: e.target.value })}
          placeholder="3850, 47984, 3389"
        />
        <SelectField
          label={t("hosts.wolRelayHost")}
          value={host.wolRelayHostId}
          onValueChange={(wolRelayHostId) => patchHost({ wolRelayHostId })}
          options={relayOptions}
        />
      </div>
      {!isValidWakeProbePortsRaw(host.wakeProbePortsRaw) && (
        <AlertBanner tone="fault" title={t("hosts.invalidProbePorts")} />
      )}
    </>
  );
}

function HostDraftEditor({
  host,
  allHosts,
  form,
}: {
  host: HostDraft;
  allHosts: HostDraft[];
  form: SettingsFormHandle;
}) {
  const { t } = useI18n();
  const requestConfirm = useConfirm();

  const handleConfirmRemoveHost = async () => {
    const ok = await requestConfirm({
      tone: "danger",
      title: t("confirm.removeHostTitle"),
      description: t("confirm.removeHostDesc"),
      targetLabel: host.label || host.id,
      detail: host.ip.trim() || host.peerUrl.trim() || undefined,
      confirmLabel: t("confirm.removeHostBtn"),
    });
    if (ok) form.removeHostDraft(host.id);
  };

  const roleOptions: SelectOption[] = [
    { value: "primary", label: t("hosts.rolePrimary") },
    { value: "peer", label: t("hosts.rolePeer") },
  ];
  const providerOptions: SelectOption[] = [
    { value: "apollo-webrtc", label: t("remote.providerApollo") },
    { value: "sunshine-webrtc", label: t("remote.providerSunshine") },
    { value: "guacd-rdp-vnc", label: t("remote.providerGuacd") },
    { value: "ironrdp-sidecar", label: t("remote.providerIronrdp") },
    { value: "touchpad-only", label: t("remote.providerTouchpad") },
    { value: "ipkvm", label: t("remote.providerIpkvm") },
    { value: "none", label: t("remote.providerNone") },
  ];
  const inputOptions =
    form.inputOptions.length > 0
      ? form.inputOptions
      : [{ value: host.inputVcp, label: `VCP ${host.inputVcp}` }];

  const patchHost = (patch: Partial<HostDraft>) =>
    form.updateHostDraft(host.id, (prev) => ({ ...prev, ...patch }));

  const subtitleParts = [
    host.os.toUpperCase(),
    host.wolMac.trim() || host.ip.trim() || host.peerUrl.trim() || host.id,
    host.remote.enabled ? host.remote.provider : t("remote.providerNone"),
  ].filter(Boolean);

  return (
    <CollapsibleRow
      title={host.label || host.id}
      subtitle={subtitleParts.join(" · ")}
      leading={<Server className="h-4 w-4 shrink-0 text-signal" />}
      trailing={
        <StatusChip tone={host.remote.enabled ? "lock" : "neutral"} size="xs">
          {host.role === "primary" ? t("hosts.rolePrimary") : t("hosts.rolePeer")}
        </StatusChip>
      }
      defaultOpen={host.role === "peer"}
    >
      <div className="flex flex-col gap-3 rounded-[12px] bg-chassis/55 p-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <FieldInput
            label={t("hosts.hostLabel")}
            value={host.label}
            onChange={(e) => patchHost({ label: e.target.value })}
            placeholder="Workstation"
          />
          <SelectField
            label={t("hosts.hostOs")}
            value={host.os}
            onValueChange={(v) => patchHost({ os: v as HostNode["os"] })}
            options={OS_OPTIONS}
          />
          <SelectField
            label={t("hosts.hostRole")}
            value={host.role}
            onValueChange={(v) => patchHost({ role: v as HostNode["role"] })}
            options={roleOptions}
          />
          <SelectField
            label={t("hosts.inputSource")}
            value={
              inputOptions.some((o) => o.value === host.inputVcp)
                ? host.inputVcp
                : inputOptions[0]!.value
            }
            onValueChange={(inputVcp) => patchHost({ inputVcp })}
            options={inputOptions}
          />
          <FieldInput
            label={t("hosts.ipAddress")}
            mono
            value={host.ip}
            onChange={(e) => patchHost({ ip: e.target.value })}
            placeholder="192.168.1.50"
          />
          <FieldInput
            label={t("hosts.peerUrl")}
            type="url"
            mono
            value={host.peerUrl}
            onChange={(e) => patchHost({ peerUrl: e.target.value })}
            placeholder="http://192.168.1.50:3850"
          />
        </div>
        {!isValidHostIpOrMdns(host.ip) && <AlertBanner tone="fault" title={t("hosts.invalidIp")} />}
        {!isValidRelayUrl(host.peerUrl) && (
          <AlertBanner tone="fault" title={t("hosts.invalidPeerUrl")} />
        )}

        <HostWolNetworkFields host={host} allHosts={allHosts} form={form} patchHost={patchHost} />

        <CollapsibleRow title={t("hosts.powerCapsTitle")} surfaceClass="bg-well/70 hover:bg-keycap-hover">
          <div className="flex flex-col gap-1">
            {CAPABILITY_ITEMS.map((item) => (
              <SettingToggleRow
                key={item.cap}
                title={t(item.labelKey)}
                checked={host.powerCapabilities.includes(item.cap)}
                onCheckedChange={(on) =>
                  patchHost({
                    powerCapabilities: on
                      ? Array.from(new Set([...host.powerCapabilities, item.cap]))
                      : host.powerCapabilities.filter((c) => c !== item.cap),
                  })
                }
                tone={item.cap === "reboot" || item.cap === "shutdown" ? "signal" : "lock"}
              />
            ))}
          </div>
        </CollapsibleRow>

        <HostRemoteProfileSection host={host} form={form} providerOptions={providerOptions} />

        {allHosts.length > 1 && (
          <div className="flex items-center justify-end gap-2 pt-1">
            <ActionButton
              variant="fault-ghost"
              size="xs"
              onClick={() => void handleConfirmRemoveHost()}
              className="min-h-[44px] sm:min-h-[32px]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{t("hosts.removeHost")}</span>
            </ActionButton>
          </div>
        )}
      </div>
    </CollapsibleRow>
  );
}

interface HostsRemoteSettingsCardProps {
  form: SettingsFormHandle;
}

export function HostsRemoteSettingsCard({ form }: HostsRemoteSettingsCardProps) {
  const { t } = useI18n();

  return (
    <SettingSection
      title={t("hosts.sectionTitle")}
      accent="signal"
      action={
        <ActionButton
          variant="bay"
          size="xs"
          onClick={form.addHostDraft}
          className="min-h-[44px] px-3 text-ink sm:min-h-[32px]"
        >
          <Plus className="h-3.5 w-3.5 text-signal" />
          <span>{t("hosts.addHost")}</span>
        </ActionButton>
      }
    >
      <div className="flex flex-col gap-2.5 py-1">
        <p className="px-0.5 text-[12px] leading-[1.5] text-ink-3">{t("hosts.sectionDesc")}</p>

        {form.hosts.length === 0 ? (
          <p className="rounded-[10px] bg-chassis/50 px-3 py-2.5 text-[12px] text-ink-3">
            {t("hosts.noHosts")}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {form.hosts.map((host) => (
              <HostDraftEditor key={host.id} host={host} allHosts={form.hosts} form={form} />
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <ActionButton
            variant="bay"
            size="xs"
            loading={form.discoveringPeers}
            onClick={() => void form.handleDiscoverPeers()}
            className="min-h-[44px] px-3 text-ink sm:min-h-[32px]"
          >
            <span>{t("peer.scanLan")}</span>
          </ActionButton>
          {form.discoveredPeers.map((p) => (
            <ActionButton
              key={p.url}
              variant="bay"
              size="xs"
              onClick={() => {
                const target = form.hosts.find((h) => h.role === "peer") ?? form.hosts[0];
                if (!target) return;
                form.updateHostDraft(target.id, (prev) => ({
                  ...prev,
                  ip: p.host || prev.ip,
                  peerUrl: p.url || prev.peerUrl,
                  wolMac: p.mac || prev.wolMac,
                  broadcastIp: p.broadcastIp || prev.broadcastIp,
                }));
              }}
              className="min-h-[44px] px-2.5 font-mono text-[11px] hover:text-signal sm:min-h-[32px]"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-lock" />
              <span>
                {p.name} · {p.host}
                {p.mac ? ` · ${p.mac}` : ""}
              </span>
            </ActionButton>
          ))}
        </div>
      </div>
    </SettingSection>
  );
}
