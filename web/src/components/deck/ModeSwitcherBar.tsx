import { Loader2, Monitor, RefreshCw, Zap } from "lucide-react";
import { motion } from "motion/react";
import { useI18n } from "../../i18n";
import type { ActiveMode, SplitLayout } from "../../lib/api";
import { SPRING_TACTILE } from "../../lib/motion";
import { ActionButton } from "../ui/Button";
import { HintTooltip } from "../ui/Tooltip";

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
  onWakeWindows,
}: ModeSwitcherBarProps) {
  const { t } = useI18n();
  const isBusy = busyAction !== null;
  const swapBusy = busyAction === "kvm:swap";
  const wakeBusy = busyAction === "win:wake";

  const modeItems: Array<{
    id: "mac" | "split" | "windows";
    label: string;
    short: string;
    keyNum: string;
  }> = [
    {
      id: "mac",
      label: macLabel ? t("deck.modeFullLabel", { label: macLabel }) : t("mode.macFull"),
      short: "Mac",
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
      short: "Win",
      keyNum: "3",
    },
  ];

  const visibleModes = pbpEnabled ? modeItems : modeItems.filter((m) => m.id !== "split");

  return (
    <div className="flex flex-col gap-2">
      {/* 3-Key Hardware Deck */}
      <div
        role="group"
        aria-label={t("hero.activeMode")}
        className={`grid h-[50px] gap-1.5 rounded-[12px] border border-line bg-well p-1.5 lg:h-[54px] ${
          pbpEnabled ? "grid-cols-3" : "grid-cols-2"
        }`}
      >
        {visibleModes.map((m) => {
          const active = activeMode === m.id;
          const spinning = busyAction === `mode:${m.id}`;
          const dimmedByOther = isBusy && !spinning;

          const keyButton = (
            <ActionButton
              key={m.id}
              variant="ghost"
              size="lg"
              disabled={isBusy}
              aria-busy={spinning || undefined}
              aria-pressed={active}
              onClick={() => onActivateMode(m.id)}
              className={`relative flex h-full min-h-0 w-full min-w-0 items-center justify-center gap-2 overflow-hidden rounded-[8px] px-2 text-[13px] hover:[--button-bg:transparent] sm:px-3 lg:text-[14px] ${
                spinning
                  ? "border border-signal bg-signal-dim font-medium text-ink opacity-100"
                  : active
                    ? "font-medium text-ink"
                    : "font-normal text-ink-2 hover:bg-keycap-hover/60 hover:text-ink"
              } ${dimmedByOther ? "opacity-45" : ""}`}
            >
              {active && !spinning && (
                <motion.span
                  layoutId="mode-key-active"
                  transition={SPRING_TACTILE}
                  className="pointer-events-none absolute inset-0 rounded-[8px] border border-signal bg-bay shadow-(--specular)"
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
                <span className="truncate sm:hidden">{m.short}</span>
                <span className="hidden truncate sm:inline">{m.label}</span>
                <span
                  className={`hidden font-mono text-[11px] md:inline ${
                    active || spinning ? "font-medium text-signal" : "text-ink-4"
                  }`}
                >
                  {m.keyNum}
                </span>
              </span>
            </ActionButton>
          );

          if (m.id === "split") {
            return (
              <HintTooltip
                key={m.id}
                content={splitAutoKvm ? t("mode.splitWithKvm") : t("mode.splitAudioOnly")}
              >
                {keyButton}
              </HintTooltip>
            );
          }
          return keyButton;
        })}
      </div>

      {/* Unified Utility Row: Swap Sides + Peer Status / Wake Windows Quick Pill */}
      {(pbpEnabled || peerConfigured) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {pbpEnabled ? (
            <ActionButton
              variant="ghost"
              size="xs"
              disabled={isBusy}
              loading={swapBusy}
              onClick={onSwapLayout}
              className="min-h-[36px] rounded-[8px] px-2 text-[12.5px] text-ink-2 hover:text-ink lg:min-h-[32px]"
            >
              {!swapBusy && <RefreshCw className="h-3.5 w-3.5 text-ink-3" />}
              <span>
                {t("mode.swapSides")} ({layout === "mac-left" ? "Mac | Win" : "Win | Mac"})
              </span>
            </ActionButton>
          ) : (
            <span />
          )}

          {peerConfigured && (
            <div className="flex items-center gap-2">
              {windowsOnline ? (
                <span className="inline-flex items-center gap-1.5 rounded-[7px] border border-lock-border bg-lock-dim px-2.5 py-1 font-mono text-[11px] font-medium text-lock">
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
                    className="min-h-[36px] rounded-[8px] border border-signal/40 px-2.5 text-[12px] lg:min-h-[32px]"
                  >
                    {!wakeBusy && <Zap className="h-3.5 w-3.5" />}
                    <span>
                      {wakeBusy ? t("deck.sendingWol") : t("bridges.wolButton")}
                    </span>
                  </ActionButton>
                </HintTooltip>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
