import { Headphones, Loader2, MousePointer2, Usb } from "lucide-react";
import { useI18n } from "../../i18n";
import type { InputEntry } from "../../lib/api";
import { useConsoleNav } from "../../state";
import { ActionButton } from "../ui/Button";
import { HintTooltip } from "../ui/Tooltip";
import { formatShortPort, type StageTelemetry } from "./stage-helpers";

interface MonitorPortRailProps {
  inputs: InputEntry[];
  telemetry: StageTelemetry;
  busyAction: string | null;
  onSwitchInput?: (inp: InputEntry) => void;
}

/**
 * Integrated physical I/O port bar directly below the monitor chassis:
 * - Physical video inputs (USB-C, DP, HDMI 1, HDMI 2) with active signal LEDs (clickable override)
 * - Live USB Hub upstream tether (HUB -> Mac / HUB -> Win + peripheral count)
 * - Compact KVM TLS & 48 kHz PCM Audio status pills linking directly to Bridges view
 */
export function MonitorPortRail({
  inputs,
  telemetry,
  busyAction,
  onSwitchInput,
}: MonitorPortRailProps) {
  const { t } = useI18n();
  const { setActiveView } = useConsoleNav();
  const isBusy = busyAction !== null;

  const {
    isSplit,
    macInputVcp,
    winInputVcp,
    activeInputVal,
    hubOnMac,
    peripheralCount,
    kvmModuleEnabled,
    kvmRunning,
    kvmLive,
    audioModuleEnabled,
    audioActive,
    audioLive,
  } = telemetry;

  const usbTargetShort = hubOnMac ? t("bridges.usbMac") : t("bridges.usbWin");
  const showKvmPill = kvmModuleEnabled || kvmRunning;
  const showAudioPill = audioModuleEnabled || audioActive;

  return (
    <div
      aria-label={t("mode.directInput")}
      className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-[12px] bg-well/75 px-2.5 py-1.5"
    >
      {/* Physical Video Input Ports (0x60) */}
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {inputs.map((inp) => {
          const isPrimarySplit = isSplit && inp.vcpValue === macInputVcp;
          const isPeerSplit = isSplit && inp.vcpValue === winInputVcp;
          const isDirectActive = !isSplit && activeInputVal === inp.vcpValue;
          const active = isDirectActive || isPrimarySplit || isPeerSplit;
          const switching = busyAction === `input:${inp.id}`;

          const ledClass = isPeerSplit
            ? "bg-lock"
            : active
              ? "bg-signal"
              : "bg-ink-4/40";

          return (
            <ActionButton
              key={inp.id}
              variant={switching ? "signal-soft" : active ? "bay" : "ghost"}
              size="xs"
              disabled={isBusy || !onSwitchInput}
              aria-pressed={active}
              aria-busy={switching || undefined}
              onClick={() => onSwitchInput?.(inp)}
              className={`h-9 min-h-[36px] gap-1.5 rounded-[7px] px-2.5 font-mono text-[11px] lg:h-8 lg:min-h-[32px] ${
                switching
                  ? "opacity-100"
                  : active
                    ? "text-ink shadow-(--specular)"
                    : "font-normal text-ink-3 hover:text-ink"
              }`}
            >
              {switching ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-signal" />
              ) : (
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${ledClass}`} />
              )}
              <span>{formatShortPort(inp.portLabel)}</span>
            </ActionButton>
          );
        })}
      </div>

      {/* Hardware USB Tether + Live Bridge Status Pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        <HintTooltip content={t("bridges.usbTitle")}>
          <ActionButton
            variant="bay"
            size="xs"
            onClick={() => setActiveView("bridges")}
            className="h-8 min-h-[32px] gap-1.5 rounded-[7px] px-2.5 font-mono text-[11px] font-normal text-ink-2 tabular-nums hover:text-ink"
          >
            <Usb className={`h-3 w-3 shrink-0 ${hubOnMac ? "text-signal" : "text-lock"}`} />
            <span>HUB → {usbTargetShort}</span>
            {peripheralCount > 0 && (
              <span className="rounded bg-well px-1 text-[11px] text-ink-3">
                {peripheralCount}
              </span>
            )}
          </ActionButton>
        </HintTooltip>

        {showKvmPill && (
          <HintTooltip content={t("bridges.kvmTitle")}>
            <ActionButton
              variant={kvmLive ? "lock-soft" : kvmRunning ? "signal-soft" : "bay"}
              size="xs"
              onClick={() => setActiveView("bridges")}
              className={`h-9 min-h-[36px] gap-1.5 rounded-[7px] px-2.5 font-mono text-[11px] lg:h-8 lg:min-h-[32px] ${
                kvmLive || kvmRunning
                  ? ""
                  : "font-normal text-ink-3 hover:text-ink"
              }`}
            >
              <MousePointer2 className="h-3 w-3 shrink-0" />
              <span>KVM</span>
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  kvmLive
                    ? "status-pulse bg-lock"
                    : kvmRunning
                      ? "bg-signal"
                      : "bg-ink-4/45"
                }`}
              />
            </ActionButton>
          </HintTooltip>
        )}

        {showAudioPill && (
          <HintTooltip content={t("bridges.audioTitle")}>
            <ActionButton
              variant={audioLive ? "lock-soft" : audioActive ? "signal-soft" : "bay"}
              size="xs"
              onClick={() => setActiveView("bridges")}
              className={`h-9 min-h-[36px] gap-1.5 rounded-[7px] px-2.5 font-mono text-[11px] lg:h-8 lg:min-h-[32px] ${
                audioLive || audioActive
                  ? ""
                  : "font-normal text-ink-3 hover:text-ink"
              }`}
            >
              <Headphones className="h-3 w-3 shrink-0" />
              <span>48k</span>
              {audioLive ? (
                <span className="flex h-2.5 items-end gap-[1.5px]" aria-hidden="true">
                  <span className="eq-bar h-1.5 w-[2px] rounded-full bg-lock" />
                  <span className="eq-bar eq-bar-2 h-2.5 w-[2px] rounded-full bg-signal" />
                  <span className="eq-bar eq-bar-3 h-2 w-[2px] rounded-full bg-lock" />
                </span>
              ) : (
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    audioActive ? "bg-signal" : "bg-ink-4/45"
                  }`}
                />
              )}
            </ActionButton>
          </HintTooltip>
        )}
      </div>
    </div>
  );
}
