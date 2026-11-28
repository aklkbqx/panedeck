import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import en from "./en.json";
import th from "./th.json";

export type Locale = "th" | "en";
export type MessageKey = keyof typeof en;
export type TranslationVars = Record<string, string | number>;

const DICTS: Record<Locale, Record<MessageKey, string>> = { th, en };

interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  toggleLocale: () => void;
  t: (key: MessageKey, vars?: TranslationVars) => string;
}

function formatMessage(template: string, vars?: TranslationVars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : `{${k}}`
  );
}

const I18nContext = createContext<I18nContextValue>({
  locale: "en",
  setLocale: () => {},
  toggleLocale: () => {},
  t: (key, vars) => formatMessage(en[key], vars),
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => {
    if (typeof window === "undefined") return "en";
    const saved = localStorage.getItem("panedeck-locale");
    if (saved === "en" || saved === "th") return saved;
    if (typeof navigator !== "undefined" && navigator.language?.toLowerCase().startsWith("th")) {
      return "th";
    }
    return "en";
  });

  useEffect(() => {
    document.documentElement.lang = locale;
    localStorage.setItem("panedeck-locale", locale);
  }, [locale]);

  const setLocale = (next: Locale) => setLocaleState(next);
  const toggleLocale = () => setLocaleState((prev) => (prev === "th" ? "en" : "th"));
  const t = (key: MessageKey, vars?: TranslationVars): string =>
    formatMessage(DICTS[locale][key] ?? en[key] ?? key, vars);

  return (
    <I18nContext.Provider value={{ locale, setLocale, toggleLocale, t }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n() {
  return useContext(I18nContext);
}
