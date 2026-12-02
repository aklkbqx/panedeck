import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ConfirmModal,
  type ConfirmModalOptions,
  type ConfirmTone,
} from "../components/ui/ConfirmModal";

export type { ConfirmModalOptions, ConfirmTone };
export type ConfirmFn = (options: ConfirmModalOptions) => Promise<boolean>;

interface QueuedConfirm {
  options: ConfirmModalOptions;
  resolve: (confirmed: boolean) => void;
}

const ConfirmContext = createContext<ConfirmFn | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<QueuedConfirm | null>(null);
  const [busy, setBusy] = useState(false);
  const activeRef = useRef<QueuedConfirm | null>(null);
  const queueRef = useRef<QueuedConfirm[]>([]);
  const inFlightRef = useRef(false);

  const advanceQueue = useCallback(() => {
    const next = queueRef.current.shift() ?? null;
    activeRef.current = next;
    setActive(next);
  }, []);

  const requestConfirm = useCallback<ConfirmFn>((options) => {
    return new Promise<boolean>((resolve) => {
      const entry: QueuedConfirm = { options, resolve };
      if (!activeRef.current) {
        activeRef.current = entry;
        setActive(entry);
      } else {
        queueRef.current.push(entry);
      }
    });
  }, []);

  const handleCancel = useCallback(() => {
    if (inFlightRef.current) return;
    const current = activeRef.current;
    if (!current) return;
    current.resolve(false);
    advanceQueue();
  }, [advanceQueue]);

  const handleConfirm = useCallback(() => {
    if (inFlightRef.current) return;
    const current = activeRef.current;
    if (!current) return;

    const action = current.options.onConfirm;
    if (!action) {
      current.resolve(true);
      advanceQueue();
      return;
    }

    inFlightRef.current = true;
    setBusy(true);
    void (async () => {
      let ok = true;
      try {
        await action();
      } catch {
        ok = false;
      } finally {
        inFlightRef.current = false;
        setBusy(false);
        current.resolve(ok);
        advanceQueue();
      }
    })();
  }, [advanceQueue]);

  useEffect(() => {
    return () => {
      activeRef.current?.resolve(false);
      activeRef.current = null;
      while (queueRef.current.length > 0) {
        queueRef.current.shift()?.resolve(false);
      }
    };
  }, []);

  return (
    <ConfirmContext.Provider value={requestConfirm}>
      {children}
      <ConfirmModal
        open={active !== null}
        options={active?.options ?? null}
        busy={busy}
        onConfirm={handleConfirm}
        onCancel={handleCancel}
      />
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): ConfirmFn {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error("useConfirm must be used within ConfirmProvider");
  return ctx;
}
