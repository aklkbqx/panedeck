import { Loader2, Monitor, MonitorPlay, RefreshCw, Touchpad, Zap } from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useState } from "react";
import { useElapsedSeconds } from "../../hooks/useElapsedSeconds";
import { useI18n } from "../../i18n";
import type { ActiveMode, SplitLayout } from "../../lib/api";
import { SPRING_TACTILE } from "../../lib/motion";
import { useConsoleNav, useConsoleRemote, useConsoleTelemetry } from "../../state";
import { ActionButton } from "../ui/Button";
import { HintTooltip } from "../ui/Tooltip";

interface ModeKeyItem {
  id: "mac" | "split" | "windows";
  label: string;
  short: string;
  keyNum: string;
}

function ModeDeckKeyButton({
  item,
  active,
  spinning,
  dimmedByOther,
  isBusy,
  splitAutoKvm,
  onActivateMode,
}: {
  item: ModeKeyItem;
  active: boolean;
  spinning: boolean;
  dimmedByOther: boolean;
  isBusy: boolean;
  splitAutoKvm: boolean;
  onActivateMode: (modeId: "mac" | "split" | "windows") => void;
}) {
  const { t } = useI18n();
  const keyButton = (
    <ActionButton
      variant="ghost"
      size="lg"
      disabled={isBusy}
      aria-busy={spinning || undefined}
      aria-pressed={active}
      onClick={() => onActivateMode(item.id)}
      className={`relative flex h-full min-h-0 w-full min-w-0 items-center justify-center gap-2 overflow-hidden rounded-[8px] px-2 text-[13px] sm:px-3 lg:text-[14px] ${
        spinning
          ? "bg-signal-dim font-medium text-ink opacity-100 [--button-bg-hover:transparent] [--button-bg-pressed:transparent]"
          : active
            ? "font-medium text-ink [--button-bg-hover:transparent] [--button-bg-pressed:transparent]"
            : "font-normal text-ink-2 hover:text-ink [--button-bg-hover:color-mix(in_oklab,var(--keycap-hover)_65%,transparent)] [--button-bg-pressed:var(--keycap-hover)]"
      } ${dimmedByOther ? "opacity-45" : ""}`}
    >
      {active && !spinning && (
        <motion.span
          layoutId="mode-key-active"
          transition={SPRING_TACTILE}
          className="pointer-events-none absolute inset-0 rounded-[8px] bg-bay shadow-(--specular)"
        >
          <span className="absolute inset-x-3 bottom-0 h-[2px] rounded-t-full bg-signal" />
        </motion.span>
      )}
      <span className="relative z-10 inline-flex min-w-0 items-center gap-1.5 sm:gap-2">
        {spinning ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-signal" />
        ) : active ? (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-signal" />
        ) : (
          <Monitor className="hidden h-3.5 w-3.5 shrink-0 text-ink-3 sm:inline" />
        )}
        <span className="truncate sm:hidden">{item.short}</span>
        <span className="hidden truncate sm:inline">{item.label}</span>
        <span
          className={`hidden font-mono text-[11px] md:inline ${
            active || spinning ? "font-medium text-signal" : "text-ink-4"
          }`}
        >
          {item.keyNum}
        </span>
      </span>
    </ActionButton>
  );

  if (item.id === "split") {
    return (
      <HintTooltip content={splitAutoKvm ? t("mode.splitWithKvm") : t("mode.splitAudioOnly")}>
        {keyButton}
      </HintTooltip>
    );
  }
  return keyButton;
}

interface ModeSwitcherBarProps {
  activeMode: ActiveMode | null;
  busyAction: string | null;
  pbpEnabled: boolean;
  splitAutoKvm: boolean;
  layout: SplitLayout;
  macLabel?: string;
  winLabel?: string;
  peerConfigured: boolean;
  windowsOnline: boolean;
  onActivateMode: (modeId: "mac" | "split" | "windows") => void;
  onSwapLayout: () => void;
  onSyncLayoutOnly?: () => void;
  onRepairSplitSources?: () => void;
  onWakeWindows: () => void;
}

/**
 * Crisp 3-key tactile hardware mode deck (Mac Fullscreen / Split PBP / Windows Fullscreen):
 * - Active key stands out via anodized bronze border + subtle 2px indicator bar (zero noisy gradients)
 * - Unified responsive utility bar underneath for Swap Sides + Wake Windows (WOL) quick pill
 */
export function ModeSwitcherBar({
  activeMode,
  busyAction,
  pbpEnabled,
  splitAutoKvm,
  layout,
  macLabel,
  winLabel,
  peerConfigured,
  windowsOnline,
  onActivateMode,
  onSwapLayout,
  onSyncLayoutOnly,
  onRepairSplitSources,
  onWakeWindows,
}: ModeSwitcherBarProps) {
  const { t } = useI18n();
  const { state } = useConsoleTelemetry();
  const isBusy = busyAction !== null;
  const swapBusy = busyAction === "kvm:swap";
  const wakeBusy = busyAction === "win:wake";
  const hasHosts = Boolean(
    state?.config.modules?.remote !== false && state?.config.hosts && state.config.hosts.length > 0
  );

  const modeItems: Array<{
    id: "mac" | "split" | "windows";
    label: string;
    short: string;
    keyNum: string;
  }> = [
    {
      id: "mac",
      label: macLabel ? t("deck.modeFullLabel", { label: macLabel }) : t("mode.macFull"),
      short: macLabel || "Mac",
      keyNum: "1",
    },
    {
      id: "split",
      label: t("mode.split"),
      short: "Split 50:50",
      keyNum: "2",
    },
    {
      id: "windows",
      label: winLabel ?? t("mode.winFull"),
      short: winLabel || "Win",
      keyNum: "3",
    },
  ];

  const visibleModes = pbpEnabled ? modeItems : modeItems.filter((m) => m.id !== "split");

  return (
    <div className="flex flex-col gap-2">
      {/* Borderless 3-Key Hardware Deck */}
      <div
        role="group"
        aria-label={t("hero.activeMode")}
        className={`grid h-[50px] gap-1.5 rounded-[12px] bg-well/85 p-1.5 lg:h-[54px] ${
          pbpEnabled ? "grid-cols-3" : "grid-cols-2"
        }`}
      >
        {visibleModes.map((m) => (
          <ModeDeckKeyButton
            key={m.id}
            item={m}
            active={activeMode === m.id}
            spinning={busyAction === `mode:${m.id}`}
            dimmedByOther={isBusy && busyAction !== `mode:${m.id}`}
            isBusy={isBusy}
            splitAutoKvm={splitAutoKvm}
            onActivateMode={onActivateMode}
          />
        ))}
      </div>

      {/* Unified Utility Row: Swap Sides (Split PBP only) + Peer Status / Wake Windows Quick Pill */}
      {((pbpEnabled && activeMode === "split") || peerConfigured || hasHosts) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {pbpEnabled && activeMode === "split" ? (
            <div className="flex flex-wrap items-center gap-1">
              <ActionButton
                variant="ghost"
                size="xs"
                disabled={isBusy}
                loading={swapBusy}
                onClick={onSwapLayout}
                className="min-h-[44px] rounded-[8px] px-2.5 text-[12.5px] text-ink-2 hover:text-ink lg:min-h-[32px]"
              >
                {!swapBusy && <RefreshCw className="h-3.5 w-3.5 text-ink-3" />}
                <span>
                  {t("mode.swapSides")} ({layout === "mac-left" ? "Mac | Win" : "Win | Mac"})
                </span>
              </ActionButton>
              {onSyncLayoutOnly && (
                <HintTooltip content={t("mode.syncLayoutOnlyHint")}>
                  <ActionButton
                    variant="ghost"
                    size="xs"
                    disabled={isBusy}
                    onClick={onSyncLayoutOnly}
                    className="min-h-[44px] rounded-[8px] px-2 text-[11.5px] text-ink-3 hover:text-ink lg:min-h-[32px]"
                  >
                    <span>{t("mode.syncLayoutOnly")}</span>
                  </ActionButton>
                </HintTooltip>
              )}
              {onRepairSplitSources && (
                <HintTooltip content={t("mode.repairSplitSourcesHint")}>
                  <ActionButton
                    variant="ghost"
                    size="xs"
                    disabled={isBusy}
                    onClick={onRepairSplitSources}
                    className="min-h-[44px] rounded-[8px] px-2 text-[11.5px] text-ink-3 hover:text-ink lg:min-h-[32px]"
                  >
                    <span>{t("mode.repairSplitSources")}</span>
                  </ActionButton>
                </HintTooltip>
              )}
            </div>
          ) : (
            <span />
          )}

          <HostQuickActionPill
            peerConfigured={peerConfigured}
            windowsOnline={windowsOnline}
            isBusy={isBusy}
            wakeBusy={wakeBusy}
            onWakeWindows={onWakeWindows}
          />
        </div>
      )}
    </div>
  );
}

function HostQuickActionPill({
  peerConfigured,
  windowsOnline,
  isBusy,
  wakeBusy,
  onWakeWindows,
}: {
  peerConfigured: boolean;
  windowsOnline: boolean;
  isBusy: boolean;
  wakeBusy: boolean;
  onWakeWindows: () => void;
}) {
  const { t } = useI18n();
  const { setActiveView } = useConsoleNav();
  const { state } = useConsoleTelemetry();
  const remote = useConsoleRemote();

  const hosts = state?.config.hosts ?? [];
  const peerHost = hosts.find((h) => h.role === "peer") ?? hosts[1] ?? hosts[0];
  const remoteEnabled = state?.config.modules?.remote !== false;
  const peerStatus = peerHost ? state?.hostsStatus?.[peerHost.id] : undefined;
  const wakeProgress = peerHost ? remote.wakeProgressByHost[peerHost.id] : undefined;
  const isWaking = Boolean(
    peerHost &&
      ((wakeProgress && wakeProgress.stage !== "failed" && wakeProgress.stage !== "remote_ready") ||
        peerStatus?.powerState === "waking")
  );
  const [fallbackWakingStart, setFallbackWakingStart] = useState<number | null>(null);
  useEffect(() => {
    setFallbackWakingStart(isWaking && !wakeProgress?.startedAt ? Date.now() : null);
  }, [isWaking, wakeProgress?.startedAt]);

  const rawElapsed = useElapsedSeconds(
    isWaking ? (wakeProgress?.startedAt ?? fallbackWakingStart) : null,
    1000
  );
  const elapsedSec = Math.max(1, Math.floor(rawElapsed));

  if (!remoteEnabled || !peerHost) {
    if (!peerConfigured) return null;
    return windowsOnline ? (
      <span className="inline-flex min-h-[36px] items-center gap-1.5 rounded-[8px] bg-lock-dim px-2.5 py-1 font-mono text-[11px] font-medium text-lock lg:min-h-[28px]">
        <span className="h-1.5 w-1.5 rounded-full bg-lock" />
        <span>{t("system.peerOnline")}</span>
      </span>
    ) : (
      <HintTooltip content={t("bridges.wolPrompt")}>
        <ActionButton
          variant="signal-soft"
          size="xs"
          disabled={isBusy}
          loading={wakeBusy}
          onClick={onWakeWindows}
          className="min-h-[44px] rounded-[8px] px-3 text-[12px] lg:min-h-[32px]"
        >
          {!wakeBusy && <Zap className="h-3.5 w-3.5" />}
          <span>{wakeBusy ? t("deck.sendingWol") : t("bridges.wolButton")}</span>
        </ActionButton>
      </HintTooltip>
    );
  }

  const provider =
    peerHost.remote?.provider ?? state?.config.modules?.remoteProvider ?? "apollo-webrtc";
  const online = peerStatus ? peerStatus.powerState === "online" : windowsOnline;
  const hasRemoteStream = peerHost.remote?.enabled !== false && provider !== "none" && provider !== "touchpad-only";
  const hasTouchpad = peerHost.powerCapabilities?.includes("touchpad") ?? true;

  if (isWaking) {
    return (
      <ActionButton
        variant="signal-soft"
        size="xs"
        onClick={() => setActiveView("remote")}
        className="min-h-[44px] rounded-[8px] px-3 font-mono text-[12px] lg:min-h-[32px]"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        <span>{t("deck.wakingElapsed", { sec: elapsedSec })}</span>
      </ActionButton>
    );
  }

  if (online) {
    if (!hasRemoteStream && !hasTouchpad) {
      return (
        <span className="inline-flex min-h-[36px] items-center gap-1.5 rounded-[8px] bg-lock-dim px-2.5 py-1 font-mono text-[11px] font-medium text-lock lg:min-h-[28px]">
          <span className="h-1.5 w-1.5 rounded-full bg-lock" />
          <span>{t("system.peerOnline")}</span>
        </span>
      );
    }
    return (
      <ActionButton
        variant={hasRemoteStream ? "lock-soft" : "bay"}
        size="xs"
        onClick={() => {
          remote.unlockAudio();
          void remote.connectHost(peerHost.id, { touchpadOnly: !hasRemoteStream });
        }}
        className="min-h-[44px] rounded-[8px] px-3 text-[12px] lg:min-h-[32px]"
      >
        {hasRemoteStream ? <MonitorPlay className="h-3.5 w-3.5" /> : <Touchpad className="h-3.5 w-3.5" />}
        <span>{hasRemoteStream ? t("deck.openRemote") : t("deck.openTouchpad")}</span>
      </ActionButton>
    );
  }

  if (!peerHost.wolMac && !peerConfigured) return null;

  return (
    <div className="flex items-center gap-1.5">
      {peerHost.wolMac && (
        <ActionButton
          variant="signal-soft"
          size="xs"
          disabled={isBusy}
          loading={wakeBusy}
          onClick={() => {
            remote.unlockAudio();
            void remote.wakeHost(peerHost.id, { autoConnectRemote: hasRemoteStream });
          }}
          className="min-h-[44px] rounded-[8px] px-3 text-[12px] lg:min-h-[32px]"
        >
          {!wakeBusy && <MonitorPlay className="h-3.5 w-3.5" />}
          <span>{t("deck.wakeAndRemote")}</span>
        </ActionButton>
      )}
      <HintTooltip content={t("bridges.wolPrompt")}>
        <ActionButton
          variant="bay"
          size="xs"
          iconOnly
          disabled={isBusy}
          loading={wakeBusy}
          onClick={onWakeWindows}
          aria-label={t("bridges.wolButton")}
          className="min-h-[44px] min-w-[44px] rounded-[8px] lg:min-h-[32px] lg:min-w-[32px]"
        >
          {!wakeBusy && <Zap className="h-3.5 w-3.5 text-signal" />}
        </ActionButton>
      </HintTooltip>
    </div>
  );
}
