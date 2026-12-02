import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from "react";
import {
  fetchAuthStatus,
  postAuthLocalUnlock,
  setStepUpRequester,
  setUnauthorizedHandler,
  type AuthStatusPayload,
  type StepUpRequestMeta,
} from "../lib/api";

export type AuthState = "checking" | "locked" | "unlocked";

export interface ConsoleAuthContextValue {
  authState: AuthState;
  setAuthState: Dispatch<SetStateAction<AuthState>>;
  lockRetryAfterSec: number;
  passkeysEnrolled: boolean;
  setPasskeysEnrolled: Dispatch<SetStateAction<boolean>>;
  tokenLoginAllowed: boolean;
  setTokenLoginAllowed: Dispatch<SetStateAction<boolean>>;
  pinEnabled: boolean;
  setPinEnabled: Dispatch<SetStateAction<boolean>>;
  autoUnlockEligible: boolean;
  autoUnlockScope: "localhost" | "lan" | null;
  publicHttpsUrl: string | null;
  dismissPasskeyPrompt: boolean;
  setDismissPasskeyPrompt: Dispatch<SetStateAction<boolean>>;
  stepUpOpen: boolean;
  setStepUpOpen: Dispatch<SetStateAction<boolean>>;
  stepUpMeta: StepUpRequestMeta | null;
  /** Coalesced step-up requester: concurrent callers share one in-flight prompt Promise. */
  requestStepUp: (meta?: StepUpRequestMeta) => Promise<boolean>;
  /** Resolve the active step-up prompt (closes dialog and notifies all coalesced callers). */
  resolveStepUp: (verified: boolean) => void;
  /** Compatibility ref for Wave 1 StepUpDialog callers; delegates to resolveStepUp. */
  stepUpResolverRef: MutableRefObject<((ok: boolean) => void) | null>;
  refreshAuthMeta: () => Promise<AuthStatusPayload | null>;
}

const ConsoleAuthContext = createContext<ConsoleAuthContextValue | null>(null);

export function ConsoleAuthProvider({ children }: { children: ReactNode }) {
  const [authState, setAuthState] = useState<AuthState>("checking");
  const authStateRef = useRef<AuthState>(authState);
  const [lockRetryAfterSec, setLockRetryAfterSec] = useState(0);
  const [passkeysEnrolled, setPasskeysEnrolled] = useState(false);
  const [tokenLoginAllowed, setTokenLoginAllowed] = useState(true);
  const [pinEnabled, setPinEnabled] = useState(false);
  const [autoUnlockEligible, setAutoUnlockEligible] = useState(false);
  const [autoUnlockScope, setAutoUnlockScope] = useState<"localhost" | "lan" | null>(null);
  const [publicHttpsUrl, setPublicHttpsUrl] = useState<string | null>(null);
  const [dismissPasskeyPrompt, setDismissPasskeyPrompt] = useState(false);
  const [stepUpOpen, setStepUpOpenRaw] = useState(false);
  const [stepUpMeta, setStepUpMeta] = useState<StepUpRequestMeta | null>(null);
  const stepUpOpenRef = useRef(false);

  const inflightStepUpRef = useRef<Promise<boolean> | null>(null);
  const rawStepUpResolveRef = useRef<((ok: boolean) => void) | null>(null);
  const stepUpResolverRef = useRef<((ok: boolean) => void) | null>(null);

  const resolveStepUp = useCallback((verified: boolean) => {
    const resolve = rawStepUpResolveRef.current;
    rawStepUpResolveRef.current = null;
    inflightStepUpRef.current = null;
    stepUpResolverRef.current = null;
    stepUpOpenRef.current = false;
    setStepUpOpenRaw(false);
    setStepUpMeta(null);
    resolve?.(verified);
  }, []);

  const setStepUpOpen = useCallback<Dispatch<SetStateAction<boolean>>>(
    (next) => {
      const resolved = typeof next === "function" ? next(stepUpOpenRef.current) : next;
      stepUpOpenRef.current = resolved;
      if (!resolved && inflightStepUpRef.current) {
        resolveStepUp(false);
        return;
      }
      if (!resolved) setStepUpMeta(null);
      setStepUpOpenRaw(resolved);
    },
    [resolveStepUp]
  );

  const requestStepUp = useCallback((meta?: StepUpRequestMeta): Promise<boolean> => {
    if (authStateRef.current === "locked") {
      return Promise.resolve(false);
    }
    if (meta && (meta.reason || meta.targetLabel)) {
      setStepUpMeta(meta);
    }
    if (inflightStepUpRef.current) {
      return inflightStepUpRef.current;
    }
    setStepUpMeta(meta && (meta.reason || meta.targetLabel) ? meta : null);
    const promise = new Promise<boolean>((resolve) => {
      rawStepUpResolveRef.current = resolve;
      stepUpResolverRef.current = (ok: boolean) => resolveStepUp(ok);
      stepUpOpenRef.current = true;
      setStepUpOpenRaw(true);
    });
    inflightStepUpRef.current = promise;
    return promise;
  }, [resolveStepUp]);

  useEffect(() => {
    authStateRef.current = authState;
    if (authState === "locked" && inflightStepUpRef.current) {
      resolveStepUp(false);
    }
  }, [authState, resolveStepUp]);

  const refreshAuthMeta = useCallback(async (): Promise<AuthStatusPayload | null> => {
    const st = await fetchAuthStatus();
    if (!st) return null;
    setPasskeysEnrolled(Boolean(st.passkeysEnrolled));
    setTokenLoginAllowed(Boolean(st.tokenLoginAllowed));
    setPinEnabled(Boolean(st.pinEnabled));
    setAutoUnlockEligible(Boolean(st.autoUnlockEligible));
    setAutoUnlockScope(st.autoUnlockScope ?? null);
    setPublicHttpsUrl(st.publicHttpsUrl ?? null);
    setLockRetryAfterSec(st.retryAfterSec ?? 0);
    return st;
  }, []);

  useEffect(() => {
    setStepUpRequester(requestStepUp);
    setUnauthorizedHandler(() => {
      if (authStateRef.current === "unlocked") {
        setAuthState("locked");
        void refreshAuthMeta();
      }
    });
    return () => {
      setStepUpRequester(null);
      setUnauthorizedHandler(null);
      const resolve = rawStepUpResolveRef.current;
      rawStepUpResolveRef.current = null;
      inflightStepUpRef.current = null;
      stepUpResolverRef.current = null;
      resolve?.(false);
    };
  }, [refreshAuthMeta, requestStepUp]);

  useEffect(() => {
    let active = true;
    void (async () => {
      const st = await refreshAuthMeta();
      if (!active) return;
      if (!st) {
        setAuthState("locked");
        return;
      }
      if (!st.authRequired || st.authenticated) {
        setAuthState("unlocked");
        return;
      }
      if (st.autoUnlockEligible && !st.manualLocked) {
        try {
          const unlockRes = await postAuthLocalUnlock();
          if (!active) return;
          if (unlockRes.ok && unlockRes.authenticated) {
            void refreshAuthMeta();
            setAuthState("unlocked");
            return;
          }
        } catch {
          // fall through to locked state when explicit local-unlock fails
        }
      }
      if (active) setAuthState("locked");
    })();
    return () => {
      active = false;
    };
  }, [refreshAuthMeta]);

  const value = useMemo<ConsoleAuthContextValue>(
    () => ({
      authState,
      setAuthState,
      lockRetryAfterSec,
      passkeysEnrolled,
      setPasskeysEnrolled,
      tokenLoginAllowed,
      setTokenLoginAllowed,
      pinEnabled,
      setPinEnabled,
      autoUnlockEligible,
      autoUnlockScope,
      publicHttpsUrl,
      dismissPasskeyPrompt,
      setDismissPasskeyPrompt,
      stepUpOpen,
      setStepUpOpen,
      stepUpMeta,
      requestStepUp,
      resolveStepUp,
      stepUpResolverRef,
      refreshAuthMeta,
    }),
    [
      authState,
      lockRetryAfterSec,
      passkeysEnrolled,
      tokenLoginAllowed,
      pinEnabled,
      autoUnlockEligible,
      autoUnlockScope,
      publicHttpsUrl,
      dismissPasskeyPrompt,
      stepUpOpen,
      setStepUpOpen,
      stepUpMeta,
      requestStepUp,
      resolveStepUp,
      refreshAuthMeta,
    ]
  );

  return <ConsoleAuthContext.Provider value={value}>{children}</ConsoleAuthContext.Provider>;
}

export function useConsoleAuth(): ConsoleAuthContextValue {
  const ctx = useContext(ConsoleAuthContext);
  if (!ctx) throw new Error("useConsoleAuth must be used within ConsoleAuthProvider");
  return ctx;
}
