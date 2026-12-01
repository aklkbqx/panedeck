import type { ReactNode } from "react";
import { useVcpValue } from "../../state";
import type { StageAspectMeta } from "./stage-helpers";

interface MonitorChassisFrameProps {
  aspect: StageAspectMeta;
  modelStamp: string;
  isTransitioning: boolean;
  asleep: boolean;
  ddcViaRelay: boolean;
  compact?: boolean;
  children: ReactNode;
}

/**
 * Isolated 2px top-bezel optical luminance hairline.
 * Subscribes only to VCP 0x10 so dragging Contrast/Volume never re-renders the bezel.
 */
function BezelLuminanceBar({
  isTransitioning,
  asleep,
}: {
  isTransitioning: boolean;
  asleep: boolean;
}) {
  const brightness = useVcpValue("0x10", 72);
  const clamped = asleep ? 0 : Math.max(2, Math.min(100, brightness));

  return (
    <div className="relative mb-[6px] h-[2px] w-full overflow-hidden rounded-full bg-white/[0.08]">
      <div
        style={{ width: `${clamped}%` }}
        className={`h-full rounded-full transition-[width,opacity] duration-150 ease-out ${
          asleep ? "bg-[#d99b52]/40 opacity-30" : "bg-[#caa278]/85"
        }`}
      />
      {isTransitioning && (
        <span
          aria-hidden="true"
          className="stage-scan-beam absolute inset-y-0 left-0 w-1/3 rounded-full bg-gradient-to-r from-transparent via-white to-transparent opacity-95"
        />
      )}
    </div>
  );
}

/**
 * Flat architectural hardware monitor enclosure (Braun / TE / Apple Studio Display):
 * - Aspect-ratio-aware machined graphite bezel with crisp 1px specular rim
 * - Always-dark optical glass aperture (#060709) in BOTH dark and light themes
 * - Authentic lower chin stamp + recessed power LED (emerald / transitioning bronze / standby amber)
 * - Minimal flat anodized architectural stand plinth (zero jagged clip-path trapezoid)
 */
export function MonitorChassisFrame({
  aspect,
  modelStamp,
  isTransitioning,
  asleep,
  ddcViaRelay,
  compact = false,
  children,
}: MonitorChassisFrameProps) {
  const ledClass = isTransitioning
    ? "status-pulse bg-[#caa278] shadow-[0_0_6px_rgba(202,162,120,0.75)]"
    : asleep
      ? "status-pulse bg-[#d99b52] shadow-[0_0_6px_rgba(217,155,82,0.7)]"
      : "bg-[#7bb395] shadow-[0_0_5px_rgba(123,179,149,0.55)]";

  return (
    <div className="flex flex-col">
      {/* Machined Hardware Enclosure */}
      <div
        className={`relative rounded-[12px] border bg-[#111318] shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_1px_2px_rgba(0,0,0,0.18)] transition-colors duration-200 ${
          compact ? "p-[6px] pb-[7px]" : "p-[8px] pb-[8px]"
        } ${isTransitioning ? "border-signal" : "border-[#2a2f3b]"}`}
      >
        <BezelLuminanceBar isTransitioning={isTransitioning} asleep={asleep} />

        {/* Dark Optical Glass Aperture (dark in BOTH themes — real panels have dark glass) */}
        <div
          className={`relative flex w-full overflow-hidden rounded-[6px] bg-[#060709] ring-1 ring-inset ring-white/[0.07] ${aspect.frameClass}`}
        >
          {children}
        </div>

        {/* Lower Bezel Chin: Model Spec Stamp + Hardware Power LED */}
        <div className="mt-[7px] flex items-center justify-between gap-2 px-1">
          <div className="flex min-w-0 items-center gap-2 font-mono text-[10px] tracking-[0.08em] text-white/45 uppercase">
            <span className="truncate">{modelStamp}</span>
            <span aria-hidden="true" className="text-white/20">
              ·
            </span>
            <span className="shrink-0 tabular-nums">{aspect.label}</span>
            {ddcViaRelay && (
              <>
                <span aria-hidden="true" className="text-white/20">
                  ·
                </span>
                <span className="shrink-0 text-[#caa278]/85">RELAY</span>
              </>
            )}
          </div>
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-200 ${ledClass}`}
          />
        </div>
      </div>

      {/* Minimal Anodized Architectural Stand Plinth */}
      <div className="flex flex-col items-center" aria-hidden="true">
        <div
          className={`border-x border-line-2/80 bg-well/90 ${aspect.standColumnClass}`}
        />
        <div
          className={`rounded-full bg-line-2 shadow-[0_1px_0_rgba(255,255,255,0.06)] ${aspect.standFootClass}`}
        />
      </div>
    </div>
  );
}
