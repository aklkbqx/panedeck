import { Popover } from "@heroui/react/popover";
import { useI18n } from "../../i18n";
import { HID_KEY, MOD_BIT } from "../../lib/remote/remote-input-encoder";
import { ActionButton } from "../ui/Button";

export type StickyModState = 0 | 1 | 2; // 0=off, 1=one-shot, 2=locked
export type StickyModsMap = Record<"ctrl" | "alt" | "meta" | "shift", StickyModState>;

interface RemoteModifierRailProps {
  hostOs: string;
  stickyMods: StickyModsMap;
  onTapModifier: (key: keyof StickyModsMap) => void;
  onSendCombo: (hidCodes: number[]) => void;
}

const MOD_DEFS: Array<{ key: keyof StickyModsMap; bit: number; hid: number; label: string }> = [
  { key: "ctrl", bit: MOD_BIT.CTRL, hid: HID_KEY.CONTROL_LEFT, label: "Ctrl" },
  { key: "alt", bit: MOD_BIT.ALT, hid: HID_KEY.ALT_LEFT, label: "Alt" },
  { key: "meta", bit: MOD_BIT.META, hid: HID_KEY.META_LEFT, label: "Win" },
  { key: "shift", bit: MOD_BIT.SHIFT, hid: HID_KEY.SHIFT_LEFT, label: "Shift" },
];

const FN_KEYS = [
  { label: "F1", hid: HID_KEY.F1 },
  { label: "F2", hid: HID_KEY.F2 },
  { label: "F3", hid: HID_KEY.F3 },
  { label: "F4", hid: HID_KEY.F4 },
  { label: "F5", hid: HID_KEY.F5 },
  { label: "F6", hid: HID_KEY.F6 },
  { label: "F7", hid: HID_KEY.F7 },
  { label: "F8", hid: HID_KEY.F8 },
  { label: "F9", hid: HID_KEY.F9 },
  { label: "F10", hid: HID_KEY.F10 },
  { label: "F11", hid: HID_KEY.F11 },
  { label: "F12", hid: HID_KEY.F12 },
];

const CHIP_CLASS = "min-h-[40px] md:min-h-[32px] shrink-0 px-2.5 font-mono text-[11.5px]";

/**
 * Sticky modifier rail (tap=one-shot, double-tap=locked), OS-aware quick combos,
 * and Arrows / F1–F12 popover. Sized for reliable thumb hits (`>=40px` on mobile).
 */
export function RemoteModifierRail({
  hostOs,
  stickyMods,
  onTapModifier,
  onSendCombo,
}: RemoteModifierRailProps) {
  const { t } = useI18n();
  const isMacHost = hostOs === "macos";

  return (
    <div className="flex items-center gap-2 overflow-x-auto pt-1 pb-0.5">
      {MOD_DEFS.map((m) => {
        const state = stickyMods[m.key];
        const label = m.key === "meta" ? (isMacHost ? "Cmd" : "Win") : m.label;
        return (
          <ActionButton
            key={m.key}
            variant={state === 2 ? "signal" : state === 1 ? "signal-soft" : "well"}
            size="xs"
            aria-pressed={state > 0}
            onClick={() => onTapModifier(m.key)}
            className={CHIP_CLASS}
          >
            <span>{label}</span>
            {state === 2 && <span className="h-1.5 w-1.5 rounded-full bg-signal-fg" />}
          </ActionButton>
        );
      })}

      <ActionButton variant="well" size="xs" onClick={() => onSendCombo([HID_KEY.ESCAPE])} className={CHIP_CLASS}>
        Esc
      </ActionButton>
      <ActionButton variant="well" size="xs" onClick={() => onSendCombo([HID_KEY.TAB])} className={CHIP_CLASS}>
        Tab
      </ActionButton>
      <ActionButton
        variant="well"
        size="xs"
        onClick={() => onSendCombo([isMacHost ? HID_KEY.META_LEFT : HID_KEY.ALT_LEFT, HID_KEY.TAB])}
        className={CHIP_CLASS}
      >
        {isMacHost ? "Cmd+Tab" : "Alt+Tab"}
      </ActionButton>
      <ActionButton
        variant="well"
        size="xs"
        onClick={() => onSendCombo([isMacHost ? HID_KEY.META_LEFT : HID_KEY.CONTROL_LEFT, HID_KEY.C])}
        className={CHIP_CLASS}
      >
        {isMacHost ? "Cmd+C" : "Ctrl+C"}
      </ActionButton>
      <ActionButton
        variant="well"
        size="xs"
        onClick={() => onSendCombo([isMacHost ? HID_KEY.META_LEFT : HID_KEY.CONTROL_LEFT, HID_KEY.V])}
        className={CHIP_CLASS}
      >
        {isMacHost ? "Cmd+V" : "Ctrl+V"}
      </ActionButton>
      <ActionButton
        variant="well"
        size="xs"
        onClick={() =>
          onSendCombo(
            isMacHost ? [HID_KEY.META_LEFT, HID_KEY.SPACE] : [HID_KEY.META_LEFT, HID_KEY.D]
          )
        }
        className={CHIP_CLASS}
      >
        {isMacHost ? t("remote.macroSpotlight") : t("remote.macroDesktop")}
      </ActionButton>
      <ActionButton
        variant="well"
        size="xs"
        onClick={() =>
          onSendCombo(
            isMacHost
              ? [HID_KEY.META_LEFT, HID_KEY.SHIFT_LEFT, HID_KEY.DIGIT4]
              : [HID_KEY.META_LEFT, HID_KEY.SHIFT_LEFT, HID_KEY.S]
          )
        }
        className={CHIP_CLASS}
      >
        {t("remote.macroScreenshot")}
      </ActionButton>
      {!isMacHost && (
        <ActionButton
          variant="signal-soft"
          size="xs"
          onClick={() => onSendCombo([HID_KEY.CONTROL_LEFT, HID_KEY.ALT_LEFT, HID_KEY.DELETE])}
          className={CHIP_CLASS}
        >
          Ctrl+Alt+Del
        </ActionButton>
      )}

      <Popover>
        <Popover.Trigger>
          <ActionButton variant="well" size="xs" className={CHIP_CLASS}>
            {t("remote.moreKeys")}
          </ActionButton>
        </Popover.Trigger>
        <Popover.Content
          placement="top end"
          offset={10}
          className="w-[min(280px,calc(100vw-24px))] rounded-[14px] bg-bay p-3 text-ink shadow-(--popover-shadow)"
        >
          <Popover.Dialog className="flex flex-col gap-2.5 outline-none">
            <div className="grid grid-cols-3 gap-1.5">
              <span />
              <ActionButton variant="well" size="xs" onClick={() => onSendCombo([HID_KEY.ARROW_UP])} className="min-h-[36px]">↑</ActionButton>
              <span />
              <ActionButton variant="well" size="xs" onClick={() => onSendCombo([HID_KEY.ARROW_LEFT])} className="min-h-[36px]">←</ActionButton>
              <ActionButton variant="well" size="xs" onClick={() => onSendCombo([HID_KEY.ARROW_DOWN])} className="min-h-[36px]">↓</ActionButton>
              <ActionButton variant="well" size="xs" onClick={() => onSendCombo([HID_KEY.ARROW_RIGHT])} className="min-h-[36px]">→</ActionButton>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {FN_KEYS.map((fn) => (
                <ActionButton
                  key={fn.label}
                  variant="well"
                  size="xs"
                  onClick={() => onSendCombo([fn.hid])}
                  className="min-h-[34px] font-mono text-[11px]"
                >
                  {fn.label}
                </ActionButton>
              ))}
            </div>
          </Popover.Dialog>
        </Popover.Content>
      </Popover>
    </div>
  );
}
