import { motion } from "motion/react";

interface PaneDeckLogoProps {
  size?: number;
  split?: boolean;
  theme?: "dark" | "light";
  className?: string;
}

const LEFT_PANE_PATH =
  "M 7.2 3.5 H 13.4 A 1.4 1.4 0 0 1 14.8 4.9 V 18.1 A 1.4 1.4 0 0 1 13.4 19.5 H 10.6 A 1.4 1.4 0 0 0 9.2 20.9 V 26.3 A 2.2 2.2 0 0 1 7.0 28.5 H 5.2 A 2.2 2.2 0 0 1 3 26.3 V 7.7 A 4.2 4.2 0 0 1 7.2 3.5 Z";

const RIGHT_PANE_PATH =
  "M 18.6 3.5 H 24.8 A 4.2 4.2 0 0 1 29 7.7 V 15.3 A 4.2 4.2 0 0 1 24.8 19.5 H 18.6 A 1.4 1.4 0 0 1 17.2 18.1 V 4.9 A 1.4 1.4 0 0 1 18.6 3.5 Z";

const DECK_BAR_PATH =
  "M 13.4 22.1 H 27.2 A 1.8 1.8 0 0 1 29 23.9 V 24.9 A 3.6 3.6 0 0 1 25.4 28.5 H 13.4 A 1.8 1.8 0 0 1 11.6 26.7 V 23.9 A 1.8 1.8 0 0 1 13.4 22.1 Z";

const SPLIT_SPRING = { type: "spring" as const, stiffness: 360, damping: 28 };

/**
 * PaneDeck "Split-Pane P" master mark on a 32x32 grid.
 * Three monolithic blocks with uniform 2.4u gutters: primary P-stem pane,
 * Signal Brass secondary split pane, and lower console deck bar.
 * Gently breathes open along the split seam when Split PBP is active.
 */
export function PaneDeckLogo({
  size = 36,
  split = true,
  theme,
  className,
}: PaneDeckLogoProps) {
  const useVars = theme === undefined;
  const isLight = theme === "light";

  const ink = useVars ? "var(--ink)" : isLight ? "#131417" : "#F4F5F7";
  const signal = useVars ? "var(--signal)" : isLight ? "#7E5731" : "#CAA278";

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 32 32"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <motion.path
        d={LEFT_PANE_PATH}
        fill={ink}
        initial={false}
        animate={{ x: split ? 0 : 0.35 }}
        transition={SPLIT_SPRING}
      />
      <motion.path
        d={RIGHT_PANE_PATH}
        fill={signal}
        initial={false}
        animate={{ x: split ? 0 : -0.65 }}
        transition={SPLIT_SPRING}
      />
      <path d={DECK_BAR_PATH} fill={ink} />
    </svg>
  );
}
