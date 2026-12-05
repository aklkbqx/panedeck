import { Input } from "@heroui/react/input";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useI18n } from "../../i18n";
import {
  domCodeToHid,
  extractComposedText,
  HID_KEY,
  INPUT_SENTINEL,
  MOD_BIT,
  modMaskFromEvent,
  resolveSoftCharHid,
} from "../../lib/remote/remote-input-encoder";
import type { StickyModsMap } from "./RemoteModifierRail";

export { extractComposedText, resolveSoftCharHid };

const SENTINEL = INPUT_SENTINEL;
export const INITIAL_STICKY_MODS: StickyModsMap = { ctrl: 0, alt: 0, meta: 0, shift: 0 };

export function stickyModsToMask(m: StickyModsMap): number {
  let mask = 0;
  if (m.ctrl > 0) mask |= MOD_BIT.CTRL;
  if (m.shift > 0) mask |= MOD_BIT.SHIFT;
  if (m.alt > 0) mask |= MOD_BIT.ALT;
  if (m.meta > 0) mask |= MOD_BIT.META;
  return mask;
}

export function useStickyModifiers() {
  const [stickyMods, setStickyMods] = useState<StickyModsMap>(INITIAL_STICKY_MODS);
  const lastModTapRef = useRef<{ key: keyof StickyModsMap; ts: number } | null>(null);

  const consumeOneShotMods = useCallback(() => {
    setStickyMods((prev) => {
      if (prev.ctrl !== 1 && prev.alt !== 1 && prev.meta !== 1 && prev.shift !== 1) return prev;
      return {
        ctrl: prev.ctrl === 1 ? 0 : prev.ctrl,
        alt: prev.alt === 1 ? 0 : prev.alt,
        meta: prev.meta === 1 ? 0 : prev.meta,
        shift: prev.shift === 1 ? 0 : prev.shift,
      };
    });
  }, []);

  const handleTapModifier = useCallback((key: keyof StickyModsMap) => {
    const now = performance.now();
    const prevTap = lastModTapRef.current;
    const isDouble = prevTap && prevTap.key === key && now - prevTap.ts < 320;
    lastModTapRef.current = { key, ts: now };
    setStickyMods((prev) => {
      const cur = prev[key];
      const nextVal: 0 | 1 | 2 = cur === 2 ? 0 : isDouble ? 2 : cur === 1 ? 0 : 1;
      return { ...prev, [key]: nextVal };
    });
  }, []);

  const clearStickyMods = useCallback(() => setStickyMods(INITIAL_STICKY_MODS), []);

  return { stickyMods, handleTapModifier, consumeOneShotMods, clearStickyMods };
}

function isBlockingDialogOpen(): boolean {
  if (typeof document === "undefined") return false;
  if (document.querySelector('[role="alertdialog"]')) return true;
  const dialogs = document.querySelectorAll('[role="dialog"]');
  for (const el of dialogs) {
    if (!el.closest('[data-remote-stage="true"]')) return true;
  }
  return false;
}

export function usePhysicalKeyboardForward(opts: {
  active: boolean;
  hiddenInputRef: RefObject<HTMLInputElement | null>;
  stickyMods: StickyModsMap;
  onKey: (hid: number, down: boolean, repeat: boolean, mods: number) => void;
  onConsumeOneShot: () => void;
}) {
  const { active, hiddenInputRef, stickyMods, onKey, onConsumeOneShot } = opts;

  useEffect(() => {
    if (!active) return;

    const shouldSkipHiddenInputChar = (e: KeyboardEvent): boolean => {
      if (document.activeElement !== hiddenInputRef.current) return false;
      const hasStickyMods = stickyModsToMask(stickyMods) !== 0;
      return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && !hasStickyMods;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (isBlockingDialogOpen()) return;
      if (shouldSkipHiddenInputChar(e)) return;
      const hid = domCodeToHid(e.code);
      if (hid === null) return;
      e.preventDefault();
      onKey(hid, true, e.repeat, modMaskFromEvent(e) | stickyModsToMask(stickyMods));
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (isBlockingDialogOpen()) return;
      if (shouldSkipHiddenInputChar(e)) return;
      if (
        document.activeElement === hiddenInputRef.current &&
        (e.key === "Enter" || e.key === "Backspace")
      ) {
        return;
      }
      const hid = domCodeToHid(e.code);
      if (hid === null) return;
      onKey(hid, false, false, modMaskFromEvent(e) | stickyModsToMask(stickyMods));
      onConsumeOneShot();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [active, hiddenInputRef, onConsumeOneShot, onKey, stickyMods]);
}

interface RemoteKeyboardCaptureProps {
  inputRef: RefObject<HTMLInputElement | null>;
  stickyMods: StickyModsMap;
  onKey: (hid: number, down: boolean, repeat: boolean, mods: number) => void;
  onTextUtf8: (text: string) => void;
  onConsumeOneShot: () => void;
}

/**
 * Hidden 16px HeroUI Input for iOS/Android soft keyboard & Thai IME composition.
 * Pre-fills `\u200B` so software Backspace reliably fires deletion -> HID Backspace.
 */
export function RemoteKeyboardCapture({
  inputRef,
  stickyMods,
  onKey,
  onTextUtf8,
  onConsumeOneShot,
}: RemoteKeyboardCaptureProps) {
  const { t } = useI18n();
  const [captureValue, setCaptureValue] = useState(SENTINEL);
  const composingRef = useRef(false);
  const lastComposedRef = useRef<{ text: string; ts: number } | null>(null);

  const handleChange = (raw: string) => {
    if (composingRef.current) {
      setCaptureValue(raw);
      return;
    }
    if (!raw.startsWith(SENTINEL)) {
      lastComposedRef.current = null;
      onKey(HID_KEY.BACKSPACE, true, false, stickyModsToMask(stickyMods));
      onKey(HID_KEY.BACKSPACE, false, false, 0);
      onConsumeOneShot();
      setCaptureValue(SENTINEL);
      return;
    }
    const inserted = raw.slice(SENTINEL.length);
    if (inserted.length > 0) {
      const recent = lastComposedRef.current;
      if (recent && inserted === recent.text && performance.now() - recent.ts < 150) {
        lastComposedRef.current = null;
        setCaptureValue(SENTINEL);
        return;
      }
      lastComposedRef.current = null;

      const mods = stickyModsToMask(stickyMods);
      if (mods !== 0 && inserted.length === 1) {
        const mapped = resolveSoftCharHid(inserted);
        if (mapped) {
          onKey(mapped.hid, true, false, mods | mapped.extraMods);
          onKey(mapped.hid, false, false, 0);
          onConsumeOneShot();
          setCaptureValue(SENTINEL);
          return;
        }
      }
      onTextUtf8(inserted);
      onConsumeOneShot();
    }
    setCaptureValue(SENTINEL);
  };

  return (
    <Input
      ref={inputRef}
      type="text"
      value={captureValue}
      data-remote-input-capture="true"
      aria-label={t("remote.keyboard")}
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      autoComplete="off"
      enterKeyHint="send"
      onChange={(e) => handleChange(e.target.value)}
      onCompositionStart={() => {
        composingRef.current = true;
        lastComposedRef.current = null;
      }}
      onCompositionEnd={(e) => {
        composingRef.current = false;
        const composed = extractComposedText(e.data, e.currentTarget.value);
        if (composed) {
          lastComposedRef.current = { text: composed, ts: performance.now() };
          onTextUtf8(composed);
          onConsumeOneShot();
        }
        e.currentTarget.value = SENTINEL;
        setCaptureValue(SENTINEL);
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        lastComposedRef.current = null;
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          onKey(HID_KEY.ENTER, true, false, stickyModsToMask(stickyMods));
          onKey(HID_KEY.ENTER, false, false, 0);
          onConsumeOneShot();
          setCaptureValue(SENTINEL);
        } else if (e.key === "Backspace" && captureValue === SENTINEL) {
          e.preventDefault();
          e.stopPropagation();
          onKey(HID_KEY.BACKSPACE, true, false, stickyModsToMask(stickyMods));
          onKey(HID_KEY.BACKSPACE, false, false, 0);
          onConsumeOneShot();
        }
      }}
      className="pointer-events-none fixed top-0 left-0 h-px w-px border-0 bg-transparent p-0 text-[16px] opacity-0 shadow-none outline-none"
    />
  );
}
