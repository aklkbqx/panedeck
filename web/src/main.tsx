import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { I18nProvider } from "./i18n";
import "./styles.css";

// CSP-safe (zero inline <script>) synchronous theme bootstrap before first paint
try {
  const saved = localStorage.getItem("panedeck-theme") ?? localStorage.getItem("display-theme");
  const initialTheme = saved === "light" ? "light" : "dark";
  const root = document.documentElement;
  root.dataset.theme = initialTheme;
  root.classList.toggle("dark", initialTheme === "dark");
  root.classList.toggle("light", initialTheme === "light");
} catch {
  // Ignore storage restrictions in private contexts
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>
);
