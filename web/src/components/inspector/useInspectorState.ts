import { useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import {
  getCapabilities,
  getVcpDirect,
  postInspectorDiff,
  postInspectorSnapshot,
  postVcp,
  type MonitorStatePayload,
  type VcpDiffEntry,
} from "../../lib/api";

export function useInspectorState(state: MonitorStatePayload | null, onRefresh: () => void) {
  const { t } = useI18n();
  const [scanningStep, setScanningStep] = useState<"snapA" | "snapB" | null>(null);
  const [rawBusy, setRawBusy] = useState<"get" | "set" | "caps" | null>(null);
  const [snapA, setSnapA] = useState<Record<string, { current: number; max?: number }> | null>(
    null
  );
  const [snapAMs, setSnapAMs] = useState<number | null>(null);
  const [diffs, setDiffs] = useState<VcpDiffEntry[]>([]);
  const [yamlText, setYamlText] = useState("");
  const [copiedYaml, setCopiedYaml] = useState(false);

  const [rawCode, setRawCode] = useState("0x60");
  const [rawVal, setRawVal] = useState("15");
  const [rawLog, setRawLog] = useState(() => t("inspectorUi.readySafe"));
  const [capsText, setCapsText] = useState("");

  const scanning = scanningStep !== null;
  const serviceIndex =
    typeof state?.selectedServiceIndex === "number"
      ? state.selectedServiceIndex
      : typeof state?.ddc?.serviceIndex === "number"
        ? state.ddc.serviceIndex
        : null;
  const values = state?.ddc?.values;
  const brightCur = typeof values?.["0x10"]?.current === "number" ? values["0x10"].current : null;
  const brightMax = typeof values?.["0x10"]?.max === "number" ? values["0x10"].max : null;
  const inputCur = typeof values?.["0x60"]?.current === "number" ? values["0x60"].current : null;
  const pbpVcpCode = state?.config.split?.pbpOnVcp || "0xA5";
  const pbpOnVal = state?.config.split?.pbpOnValue ?? null;
  const pbpOffVal = state?.config.split?.pbpOffValue ?? null;
  const pbpSwapCode = state?.config.split?.pbpSwapVcp || "0xF6";
  const pbpSwapVal = state?.config.split?.pbpSwapValue ?? null;
  const pbpCur =
    typeof values?.[pbpVcpCode]?.current === "number" ? values[pbpVcpCode].current : null;
  const matchedProfile = state?.matchedProfile?.profile;
  const profileId = matchedProfile?.id ?? state?.config.profileId ?? "generic-mccs";
  const edidPnp = state?.display?.edidPnp ?? matchedProfile?.edidPnp ?? "ANY";
  const configuredInputsSummary = state?.config.inputs?.length
    ? state.config.inputs.map((i) => `${i.hex} (${i.portLabel})`).join(" · ")
    : "--";

  const effectiveYaml =
    yamlText ||
    [
      `id: ${profileId}`,
      `edidPnp: ${edidPnp}`,
      `pbpVcp: ${pbpVcpCode || "none"} (on: ${pbpOnVal ?? "--"}, off: ${pbpOffVal ?? "--"})`,
      `pbpSwapVcp: ${pbpSwapCode || "none"}${pbpSwapVal !== null ? `=${pbpSwapVal}` : ""}`,
      `license: CC0-1.0`,
    ].join("\n");

  const handleSnapA = async () => {
    if (scanning) return;
    setScanningStep("snapA");
    try {
      const res = await postInspectorSnapshot({ serviceIndex });
      if (res.ok && res.values) {
        setSnapA(res.values);
        setSnapAMs(res.elapsedMs ?? null);
        setDiffs([]);
        setYamlText("");
        toast.success(t("inspectorUi.snapARecorded", { count: Object.keys(res.values).length }));
      } else {
        toast.error(res.error ?? "snapshot_failed");
      }
    } catch {
      toast.error("snapshot_failed");
    } finally {
      setScanningStep(null);
    }
  };

  const handleSnapB = async () => {
    if (scanning) return;
    if (!snapA) {
      await handleSnapA();
      return;
    }
    setScanningStep("snapB");
    try {
      const snapBRes = await postInspectorSnapshot({ serviceIndex });
      if (!snapBRes.ok || !snapBRes.values) {
        toast.error(snapBRes.error ?? "snapshot_b_failed");
        return;
      }
      const diffRes = await postInspectorDiff({
        before: snapA,
        after: snapBRes.values,
        displayName: state?.display?.name || state?.config.monitorName || "Custom Display",
        edidPnp: state?.display?.edidPnp,
        aspectRatio: state?.display?.aspectRatio,
        nativeWidth: state?.display?.pixelWidth ?? undefined,
        nativeHeight: state?.display?.pixelHeight ?? undefined,
      });
      if (diffRes.ok) {
        setDiffs(diffRes.diffs ?? []);
        setYamlText(diffRes.yaml ?? "");
        if ((diffRes.diffs?.length ?? 0) > 0) {
          toast.success(`${t("inspector.diffFound")}: ${diffRes.diffs!.length}`);
        } else toast.info(t("inspector.noDiff"));
      }
    } catch {
      toast.error("snapshot_b_failed");
    } finally {
      setScanningStep(null);
    }
  };

  const handleExportYaml = async () => {
    try {
      await navigator.clipboard.writeText(effectiveYaml);
      setCopiedYaml(true);
      setTimeout(() => setCopiedYaml(false), 1800);
      toast.success(t("inspectorUi.yamlCopied"));
    } catch {
      toast.error(t("inspectorUi.yamlCopyBlocked"));
    }
  };

  const handleDownloadYaml = () => {
    const blob = new Blob([effectiveYaml], { type: "text/yaml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${profileId}.yaml`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const cleanYaml = effectiveYaml
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<lan-ip>")
    .replace(/\/Users\/[^\s]+|\/home\/[^\s]+/g, "<path>");
  const rawDisplay = state?.display?.name?.trim() || "Custom Display";
  const githubIssueUrl = `https://github.com/aklkbqx/panedeck/issues/new?title=${encodeURIComponent(
    `[Profile] ${rawDisplay} (${edidPnp})`
  )}&body=${encodeURIComponent(
    `### CC0-1.0 Community Monitor Profile Submission\n\n- **EDID PNP:** ${edidPnp}\n- **Display:** ${rawDisplay}\n\n\`\`\`yaml\n${cleanYaml}\n\`\`\`\n`
  )}`;

  const handleRawGet = async () => {
    if (rawBusy) return;
    setRawBusy("get");
    try {
      const res = await getVcpDirect(rawCode.trim(), { serviceIndex });
      setRawLog(JSON.stringify(res, null, 2));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "request_failed";
      setRawLog(JSON.stringify({ ok: false, error: msg }, null, 2));
      toast.error(msg);
    } finally {
      setRawBusy(null);
    }
  };

  const handleRawSet = async () => {
    if (rawBusy) return;
    setRawBusy("set");
    try {
      const res = await postVcp(rawCode.trim(), rawVal.trim(), { serviceIndex });
      setRawLog(JSON.stringify(res, null, 2));
      if (res.ok) {
        toast.success(`VCP ${rawCode.trim()} = ${rawVal.trim()}`);
        onRefresh();
      } else {
        toast.error(t("inspectorUi.setFailed", { code: rawCode.trim() }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "request_failed";
      setRawLog(JSON.stringify({ ok: false, error: msg }, null, 2));
      toast.error(t("inspectorUi.setFailed", { code: rawCode.trim() }));
    } finally {
      setRawBusy(null);
    }
  };

  const handleLoadCaps = async () => {
    if (rawBusy) return;
    setRawBusy("caps");
    try {
      const res = await getCapabilities(true, { serviceIndex });
      setCapsText(res.capabilities ? String(res.capabilities) : JSON.stringify(res));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "request_failed";
      setCapsText(JSON.stringify({ ok: false, error: msg }));
      toast.error(msg);
    } finally {
      setRawBusy(null);
    }
  };

  return {
    scanning, scanningStep, rawBusy, snapA, snapAMs, diffs, yamlText, copiedYaml,
    rawCode, setRawCode, rawVal, setRawVal, rawLog, capsText,
    brightCur, brightMax, inputCur, pbpVcpCode, pbpOnVal, pbpOffVal, pbpSwapCode, pbpSwapVal, pbpCur,
    profileId, edidPnp, configuredInputsSummary, githubIssueUrl,
    handleSnapA, handleSnapB, handleExportYaml, handleDownloadYaml, handleRawGet, handleRawSet, handleLoadCaps,
  };
}
