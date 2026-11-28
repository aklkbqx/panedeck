/**
 * Shared PaneDeck motion tokens (Hardware Instrument precision).
 * All transforms & opacities are WAAPI GPU-composited in motion@14.14.0+.
 */

export const EASE_OUT = [0.23, 1, 0.32, 1] as const;
export const EASE_IN_OUT = [0.77, 0, 0.175, 1] as const;

/** Machined detent spring for sliding pills, segmented tabs, USB hub & mode switches */
export const SPRING_TACTILE = {
  type: "spring" as const,
  stiffness: 460,
  damping: 34,
  mass: 0.72,
};

/** Physical monitor stage morph spring (32:9 split/merge & side swap) */
export const SPRING_STAGE = {
  type: "spring" as const,
  stiffness: 360,
  damping: 32,
  mass: 0.9,
};

/** Gentle precision spring for panel swaps and disclosures */
export const SPRING_GENTLE = {
  type: "spring" as const,
  stiffness: 320,
  damping: 30,
  mass: 0.85,
};

/** Smooth accordion / collapsible expand & collapse */
export const COLLAPSE_TRANSITION = {
  duration: 0.2,
  ease: EASE_OUT,
} as const;

/** Directional view crossfade (Console <-> Monitor Inspector, Modal Tabs, LockScreen Forms) */
export const VIEW_SWAP_TRANSITION = {
  duration: 0.2,
  ease: EASE_OUT,
} as const;
