import {
  Cable,
  Monitor,
  MonitorPlay,
  ScrollText,
  Settings,
  ShieldCheck,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import type { MessageKey, TranslationVars } from "../../i18n";
import type {
  ConnectedDisplay,
  MonitorStatePayload,
  RealtimeStatus,
  RealtimeTransport,
} from "../../lib/api";
import type { ConsoleView, MobileTab } from "../../state";
import type { SelectOption } from "../ui/SelectField";

export interface ShellNavItem {
  id: ConsoleView;
  labelKey: MessageKey;
  icon: LucideIcon;
}

export const CONTROL_NAV_ITEMS: readonly ShellNavItem[] = [
  { id: "console", labelKey: "nav.console", icon: Monitor },
  { id: "remote", labelKey: "nav.remote", icon: MonitorPlay },
  { id: "bridges", labelKey: "nav.bridges", icon: Cable },
  { id: "inspector", labelKey: "nav.inspector", icon: Terminal },
];

export const SYSTEM_NAV_ITEMS: readonly ShellNavItem[] = [
  { id: "logs", labelKey: "nav.logs", icon: ScrollText },
  { id: "security", labelKey: "nav.security", icon: ShieldCheck },
  { id: "settings", labelKey: "nav.settingsView", icon: Settings },
];

export function resolveViewTitleKey(
  activeView: ConsoleView,
  isMobile: boolean,
  mobileTab: MobileTab
): MessageKey {
  if (isMobile && activeView === "console" && mobileTab === "picture") {
    return "nav.pictureTitle";
  }
  switch (activeView) {
    case "console":
      return "nav.console";
    case "remote":
      return "nav.remote";
    case "bridges":
      return "nav.bridges";
    case "inspector":
      return "nav.inspector";
    case "logs":
      return "nav.logs";
    case "security":
      return "nav.security";
    case "settings":
      return "nav.settingsView";
  }
}

export interface ShellDisplayMeta {
  ddcOnline: boolean;
  shortMonitor: string;
  compactModel: string;
  aspectBadge: string;
  displays: ConnectedDisplay[];
  activeServiceIndex: number | null;
  activeDdcSupported: boolean;
  activeTransport?: string;
  displayOptions: SelectOption[];
  hostText: string;
  ddcLabel: string;
  realtimeTitle: string;
  realtimeBadge: "DEMO" | "SSE" | "WS";
}

/**
 * Pure display & transport metadata derivation for the workspace shell.
 * Zero ref mutations or side effects during render.
 */
export function deriveShellDisplayMeta(params: {
  state: MonitorStatePayload | null;
  displays: ConnectedDisplay[];
  activeDisplay: ConnectedDisplay | null;
  activeServiceIndex: number | null;
  activeDdcSupported: boolean;
  activeTransport?: string;
  realtimeStatus: RealtimeStatus;
  realtimeTransport: RealtimeTransport;
  t: (key: MessageKey, vars?: TranslationVars) => string;
}): ShellDisplayMeta {
  const {
    state,
    displays,
    activeServiceIndex,
    activeDdcSupported,
    activeTransport,
    realtimeStatus,
    realtimeTransport,
    t,
  } = params;

  const ddcOnline = Boolean(state?.ddc?.ok && state?.ddc?.responsive !== false);
  const rawDisplayName = state?.display?.name?.trim() || "";
  const cleanDisplayName =
    rawDisplayName && !/^spdisplays_/i.test(rawDisplayName) ? rawDisplayName : "";
  const shortMonitor = (cleanDisplayName || state?.config.monitorName || "Universal Display")
    .replace(/^Philips Brilliance\s+/i, "Philips ")
    .trim();
  const compactModel = shortMonitor.replace(/^Philips\s+/i, "");
  const aspectBadge =
    state?.matchedProfile?.profile.aspectRatio ?? state?.display?.aspectRatio ?? "32:9";

  const displayOptions: SelectOption[] = displays.map((d) => {
    const svcVal = d.serviceIndex ?? d.index;
    const aspect = d.aspectRatio || aspectBadge;
    const tag = d.builtin
      ? ` · ${t("display.builtin")}`
      : d.ddcSupported
        ? ""
        : ` · ${t("display.softwareDim")}`;
    return { value: String(svcVal), label: `${d.name} · ${aspect}${tag}` };
  });

  const hostText =
    typeof window !== "undefined" && window.location.hostname
      ? window.location.hostname
      : (state?.host ?? "localhost");

  const ddcLabel = ddcOnline
    ? state?.ddc?.via === "windows-relay"
      ? t("nav.ddcRelay")
      : t("nav.ddcOnline")
    : t("nav.ddcStandby");

  const realtimeTitle =
    realtimeStatus !== "connected"
      ? t("realtime.reconnecting")
      : realtimeTransport === "demo"
        ? t("realtime.demo")
        : realtimeTransport === "sse"
          ? t("realtime.sse")
          : t("realtime.ws");

  const realtimeBadge =
    realtimeTransport === "demo" ? "DEMO" : realtimeTransport === "sse" ? "SSE" : "WS";

  return {
    ddcOnline,
    shortMonitor,
    compactModel,
    aspectBadge,
    displays,
    activeServiceIndex,
    activeDdcSupported,
    activeTransport,
    displayOptions,
    hostText,
    ddcLabel,
    realtimeTitle,
    realtimeBadge,
  };
}
