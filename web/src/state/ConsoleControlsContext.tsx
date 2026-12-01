import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from "react";
import type { MonitorStatePayload } from "../lib/api";
import { createVcpStore, DEFAULT_VCP_VALUES, normalizeVcpKey, type VcpStore } from "./vcp-store";

export interface ConsoleControlsContextValue {
  vcpStore: VcpStore;
  syncAllBrightness: boolean;
  setSyncAllBrightness: Dispatch<SetStateAction<boolean>>;
  syncAllBrightnessRef: MutableRefObject<boolean>;
  justCompletedPreset: string | null;
  setJustCompletedPreset: Dispatch<SetStateAction<string | null>>;
  presetFlashTimer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  sliderTimers: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;
  pendingVcpsRef: MutableRefObject<Record<string, boolean>>;
  setPendingVcps: Dispatch<SetStateAction<Record<string, boolean>>>;
  setLiveBrightness: Dispatch<SetStateAction<number>>;
  setLiveContrast: Dispatch<SetStateAction<number>>;
  setLiveVolume: Dispatch<SetStateAction<number>>;
  syncSlidersFromState: (data: MonitorStatePayload) => void;
}

const ConsoleControlsContext = createContext<ConsoleControlsContextValue | null>(null);

export function ConsoleControlsProvider({ children }: { children: ReactNode }) {
  const [vcpStore] = useState<VcpStore>(() => createVcpStore());

  const [syncAllBrightness, setSyncAllBrightness] = useState(false);
  const syncAllBrightnessRef = useRef(false);
  const [justCompletedPreset, setJustCompletedPreset] = useState<string | null>(null);
  const presetFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sliderTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(vcpStore.getTimerMap());
  const pendingVcpsRef = useRef<Record<string, boolean>>(vcpStore.getPendingSnapshot());

  useEffect(() => {
    syncAllBrightnessRef.current = syncAllBrightness;
  }, [syncAllBrightness]);

  useEffect(() => {
    return vcpStore.subscribePending(() => {
      pendingVcpsRef.current = vcpStore.getPendingSnapshot();
    });
  }, [vcpStore]);

  useEffect(() => {
    return () => {
      if (presetFlashTimer.current) clearTimeout(presetFlashTimer.current);
      vcpStore.clearAllTimers();
    };
  }, [vcpStore]);

  const setPendingVcps = useCallback<Dispatch<SetStateAction<Record<string, boolean>>>>(
    (next) => {
      if (typeof next === "function") {
        vcpStore.replacePending(next);
      } else {
        vcpStore.replacePending(() => next);
      }
      pendingVcpsRef.current = vcpStore.getPendingSnapshot();
    },
    [vcpStore]
  );

  const makeLiveSetter = useCallback(
    (code: "0x10" | "0x12" | "0x62"): Dispatch<SetStateAction<number>> =>
      (next) => {
        const cur = vcpStore.getValue(code, DEFAULT_VCP_VALUES[code]);
        const val = typeof next === "function" ? next(cur) : next;
        vcpStore.setLiveValue(code, val);
      },
    [vcpStore]
  );

  const setLiveBrightness = useMemo(() => makeLiveSetter("0x10"), [makeLiveSetter]);
  const setLiveContrast = useMemo(() => makeLiveSetter("0x12"), [makeLiveSetter]);
  const setLiveVolume = useMemo(() => makeLiveSetter("0x62"), [makeLiveSetter]);

  const syncSlidersFromState = useCallback(
    (data: MonitorStatePayload) => {
      vcpStore.syncFromState(data);
    },
    [vcpStore]
  );

  const value = useMemo<ConsoleControlsContextValue>(
    () => ({
      vcpStore,
      syncAllBrightness,
      setSyncAllBrightness,
      syncAllBrightnessRef,
      justCompletedPreset,
      setJustCompletedPreset,
      presetFlashTimer,
      sliderTimers,
      pendingVcpsRef,
      setPendingVcps,
      setLiveBrightness,
      setLiveContrast,
      setLiveVolume,
      syncSlidersFromState,
    }),
    [
      vcpStore,
      syncAllBrightness,
      justCompletedPreset,
      setPendingVcps,
      setLiveBrightness,
      setLiveContrast,
      setLiveVolume,
      syncSlidersFromState,
    ]
  );

  return (
    <ConsoleControlsContext.Provider value={value}>{children}</ConsoleControlsContext.Provider>
  );
}

export function useConsoleControls(): ConsoleControlsContextValue {
  const ctx = useContext(ConsoleControlsContext);
  if (!ctx) throw new Error("useConsoleControls must be used within ConsoleControlsProvider");
  return ctx;
}

/** Subscribe to a single VCP live optimistic value without re-rendering siblings or shell. */
export function useVcpValue(code: string, fallback = 0): number {
  const { vcpStore } = useConsoleControls();
  const key = normalizeVcpKey(code);
  return useSyncExternalStore(
    useCallback((cb) => vcpStore.subscribeCode(key, cb), [vcpStore, key]),
    () => vcpStore.getValue(key, fallback),
    () => fallback
  );
}

/** Subscribe to a single VCP hardware-confirmed value (PrecisionFader green tick). */
export function useVcpConfirmed(code: string): number | null {
  const { vcpStore } = useConsoleControls();
  const key = normalizeVcpKey(code);
  return useSyncExternalStore(
    useCallback((cb) => vcpStore.subscribeCode(key, cb), [vcpStore, key]),
    () => vcpStore.getConfirmed(key),
    () => null
  );
}

/** Subscribe to whether a single VCP write is currently in flight. */
export function useVcpPending(code: string): boolean {
  const { vcpStore } = useConsoleControls();
  const key = normalizeVcpKey(code);
  return useSyncExternalStore(
    useCallback((cb) => vcpStore.subscribeCode(key, cb), [vcpStore, key]),
    () => vcpStore.isPending(key),
    () => false
  );
}

/** Convenience combined selector for a single VCP slider (re-renders ONLY when this code changes). */
export function useVcpControl(code: string, fallback = 0) {
  const value = useVcpValue(code, fallback);
  const confirmed = useVcpConfirmed(code);
  const pending = useVcpPending(code);
  return { value, confirmed, pending };
}

/** Subscribe to the full pending VCP map (primarily for compatibility wrappers). */
export function usePendingVcps(): Record<string, boolean> {
  const { vcpStore } = useConsoleControls();
  return useSyncExternalStore(
    useCallback((cb) => vcpStore.subscribePending(cb), [vcpStore]),
    () => vcpStore.getPendingSnapshot(),
    () => ({})
  );
}
