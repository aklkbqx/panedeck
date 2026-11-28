import { useId } from "react";
import { motion } from "motion/react";

interface PaneDeckLogoProps {
  size?: number;
  split?: boolean;
  theme?: "dark" | "light";
  className?: string;
}

/**
 * Exact Concept A — "Split-Bezel Signal Aperture" icon matching panedeck-dark.svg / panedeck-light.svg.
 * Uses machined evenodd twin-pane cutout, vivid amber/mint pane telemetry, optical bridge slit,
 * and subtle spring seam micro-motion when transitioning between Full and Split PBP.
 */
export function PaneDeckLogo({
  size = 36,
  split = true,
  theme,
  className,
}: PaneDeckLogoProps) {
  const uid = useId().replace(/:/g, "");
  const spring = { type: "spring" as const, stiffness: 360, damping: 28 };

  const useVars = theme === undefined;
  const isLight = theme === "light";

  const chassisTop = useVars ? "var(--bay)" : isLight ? "#FFFFFF" : "#191C24";
  const chassisBot = useVars ? "var(--well)" : isLight ? "#EAE8E0" : "#090A0C";
  const tileStroke = useVars ? "var(--line)" : isLight ? "#D9D7CE" : "#282D39";
  const paneLTop = useVars ? "var(--bay)" : isLight ? "#FFFFFF" : "#191C24";
  const paneLBot = useVars ? "var(--chassis)" : isLight ? "#F5F4F0" : "#12141A";
  const paneRTop = useVars ? "var(--chassis)" : isLight ? "#F5F4F0" : "#12141A";
  const paneRBot = useVars ? "var(--well)" : isLight ? "#EAE8E0" : "#090A0C";
  const frameFill = useVars ? "var(--ink)" : isLight ? "#131417" : "#F4F5F7";
  const amber = useVars ? "var(--signal)" : isLight ? "#7E5731" : "#CAA278";
  const mint = useVars ? "var(--lock)" : isLight ? "#346A4F" : "#7BB395";
  const coreSlit = useVars ? "var(--ink-inverse)" : isLight ? "#FAFAFA" : "#0E1015";
  const lineL1 = useVars ? "var(--ink-3)" : isLight ? "#5F636E" : "#868B99";
  const lineL2 = useVars ? "var(--line)" : isLight ? "#D9D7CE" : "#282D39";
  const lineR1 = useVars ? "var(--line-2)" : isLight ? "#C9C6BB" : "#343B4A";
  const lineR2 = useVars ? "var(--line)" : isLight ? "#D9D7CE" : "#282D39";
  const railFill = useVars ? "var(--ink-3)" : isLight ? "#5F636E" : "#868B99";

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 128 128"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <defs>
        <linearGradient id={`pd-c-${uid}`} x1="64" y1="6" x2="64" y2="122" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={chassisTop} />
          <stop offset="100%" stopColor={chassisBot} />
        </linearGradient>
        <linearGradient id={`pd-l-${uid}`} x1="24" y1="36" x2="24" y2="82" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={paneLTop} />
          <stop offset="100%" stopColor={paneLBot} />
        </linearGradient>
        <linearGradient id={`pd-r-${uid}`} x1="68" y1="36" x2="68" y2="82" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={paneRTop} />
          <stop offset="100%" stopColor={paneRBot} />
        </linearGradient>
      </defs>

      {/* Hardware tile */}
      <rect x="6" y="6" width="116" height="116" rx="28" fill={`url(#pd-c-${uid})`} />
      <rect x="6.75" y="6.75" width="114.5" height="114.5" rx="27.25" stroke={tileStroke} strokeWidth="1.5" />

      {/* Recessed twin display panes */}
      <motion.g animate={{ x: split ? -0.75 : 0 }} transition={spring}>
        <rect x="24" y="36" width="37" height="46" rx="5" fill={`url(#pd-l-${uid})`} />
        <rect x="30" y="43" width="17" height="3.5" rx="1.75" fill={amber} />
        <rect x="30" y="69" width="21" height="2.5" rx="1.25" fill={lineL1} />
        <rect x="30" y="74.5" width="13" height="2" rx="1" fill={lineL2} />
      </motion.g>

      <motion.g animate={{ x: split ? 0.75 : 0 }} transition={spring}>
        <rect x="67" y="36" width="37" height="46" rx="5" fill={`url(#pd-r-${uid})`} />
        <rect x="74" y="43" width="13" height="3.5" rx="1.75" fill={mint} />
        <rect x="74" y="69" width="19" height="2.5" rx="1.25" fill={lineR1} />
        <rect x="74" y="74.5" width="11" height="2" rx="1" fill={lineR2} />
      </motion.g>

      {/* Split-Bezel machined frame using evenodd twin-pane cutout */}
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        fill={frameFill}
        d="M27 29H101C106.523 29 111 33.477 111 39V79C111 84.523 106.523 89 101 89H27C21.477 89 17 84.523 17 79V39C17 33.477 21.477 29 27 29ZM29 36C26.239 36 24 38.239 24 41V77C24 79.761 26.239 82 29 82H56C58.761 82 61 79.761 61 77V65H67V77C67 79.761 69.239 82 72 82H99C101.761 82 104 79.761 104 77V41C104 38.239 101.761 36 99 36H72C69.239 36 67 38.239 67 41V53H61V41C61 38.239 58.761 36 56 36H29Z"
      />

      {/* Signal Amber KVM/Audio bridge bar with precision optical core slit */}
      <rect x="51" y="55" width="26" height="8" rx="4" fill={amber} />
      <rect x="57" y="58" width="14" height="2" rx="1" fill={coreSlit} />

      {/* Machined hardware deck rail + Lock Emerald LED */}
      <rect x="38" y="97" width="40" height="5.5" rx="2.75" fill={railFill} />
      <circle cx="86" cy="99.75" r="3" fill={mint} />
    </svg>
  );
}
