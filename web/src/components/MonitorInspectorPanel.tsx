import { ArrowLeft, Check, Copy, Download, ExternalLink, Loader2, Terminal } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../i18n";
import {
  getCapabilities,
  getVcpDirect,
  postInspectorDiff,
  postInspectorSnapshot,
  postVcp,
  VENDOR_CODES,
  type MonitorStatePayload,
  type VcpDiffEntry,
} from "../lib/api";
import { CollapsibleRow, FieldInput } from "./ui/FieldPrimitives";
import { InspectorScanSkeleton } from "./ui/Skeleton";

interface MonitorInspectorPanelProps {
  state: MonitorStatePayload | null;
  onRefresh: () => void;
  onBack?: () => void;
}

/**
 * Screen 6 — Monitor Inspector & "Teach Your Monitor" Safe 2-Tier VCP Diff Recorder:
 * - Full per-action loading states (Capture A, Diff B, GET, SET, Capabilities)
 * - Skeleton shimmer inside Snapshot & Capabilities blocks during hardware probes
 * - Animated borderless CollapsibleRow replacing raw `<details>` + panedeck-scroll clearance
 */
export function MonitorInspectorPanel({ state, onRefresh, onBack }: MonitorInspectorPanelProps) {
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
  const configuredInputsSummary =
    state?.config.inputs?.length
      ? state.config.inputs.map((i) => `${i.hex} (${i.portLabel})`).join(" · ")
      : "--";

  const handleSnapA = async () => {
    if (scanning) return;
    setScanningStep("snapA");
    const res = await postInspectorSnapshot();
    setScanningStep(null);
    if (res.ok && res.values) {
      setSnapA(res.values);
      setSnapAMs(res.elapsedMs ?? null);
      setDiffs([]);
      setYamlText("");
      toast.success(
        t("inspectorUi.snapARecorded", { count: Object.keys(res.values).length })
      );
    } else {
      toast.error(res.error ?? "snapshot_failed");
    }
  };

  const handleSnapB = async () => {
    if (scanning) return;
    if (!snapA) {
      await handleSnapA();
      return;
    }
    setScanningStep("snapB");
    const snapBRes = await postInspectorSnapshot();
    if (!snapBRes.ok || !snapBRes.values) {
      setScanningStep(null);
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
    setScanningStep(null);
    if (diffRes.ok) {
      setDiffs(diffRes.diffs ?? []);
      setYamlText(diffRes.yaml ?? "");
      if ((diffRes.diffs?.length ?? 0) > 0) {
        toast.success(`${t("inspector.diffFound")}: ${diffRes.diffs!.length}`);
      } else {
        toast.info(t("inspector.noDiff"));
      }
    }
  };

  const profilePreviewYaml = [
    `id: ${profileId}`,
    `edidPnp: ${edidPnp}`,
    `pbpVcp: ${pbpVcpCode || "none"} (on: ${pbpOnVal ?? "--"}, off: ${pbpOffVal ?? "--"})`,
    `pbpSwapVcp: ${pbpSwapCode || "none"}${pbpSwapVal !== null ? `=${pbpSwapVal}` : ""}`,
    `license: CC0-1.0`,
  ].join("\n");

  const effectiveYaml = yamlText || profilePreviewYaml;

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

  const buildGithubProfileIssueUrl = () => {
    const cleanYaml = effectiveYaml
      .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<lan-ip>")
      .replace(/\/Users\/[^\s]+|\/home\/[^\s]+/g, "<path>");
    const rawDisplay = state?.display?.name?.trim() || "Custom Display";
    const safeTitle = encodeURIComponent(`[Profile] ${rawDisplay} (${edidPnp})`);
    const safeBody = encodeURIComponent(
      `### CC0-1.0 Community Monitor Profile Submission\n\n- **EDID PNP:** ${edidPnp}\n- **Display:** ${rawDisplay}\n\n\`\`\`yaml\n${cleanYaml}\n\`\`\`\n`
    );
    return `https://github.com/aklkbqx/panedeck/issues/new?title=${safeTitle}&body=${safeBody}`;
  };

  const handleRawGet = async () => {
    if (rawBusy) return;
    setRawBusy("get");
    const res = await getVcpDirect(rawCode.trim());
    setRawBusy(null);
    setRawLog(JSON.stringify(res, null, 2));
  };

  const handleRawSet = async () => {
    if (rawBusy) return;
    setRawBusy("set");
    const res = await postVcp(rawCode.trim(), rawVal.trim());
    setRawBusy(null);
    setRawLog(JSON.stringify(res, null, 2));
    if (res.ok) {
      toast.success(`VCP ${rawCode.trim()} = ${rawVal.trim()}`);
      onRefresh();
    } else {
      toast.error(
        t("inspectorUi.setFailed", { code: rawCode.trim() })
      );
    }
  };

  const handleLoadCaps = async () => {
    if (rawBusy) return;
    setRawBusy("caps");
    const res = await getCapabilities(true);
    setRawBusy(null);
    setCapsText(res.capabilities ? String(res.capabilities) : JSON.stringify(res));
  };

  const hex4 = (n: number) => `0x${n.toString(16).toUpperCase().padStart(4, "0")}`;
  const hex2 = (n: number) => `0x${n.toString(16).toUpperCase().padStart(2, "0")}`;

  return (
    <div className="flex flex-col gap-4">
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          className="group tactile inline-flex items-center gap-2 self-start rounded-[8px] px-1 py-0.5 text-[13px] font-medium text-ink-2 hover:text-ink"
        >
          <ArrowLeft className="h-4 w-4 transition-transform duration-150 ease-out group-hover:-translate-x-0.5" />
          <span>{t("inspectorUi.back")}</span>
        </button>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.29fr)_1px_minmax(320px,1fr)] lg:items-start lg:gap-0">
        {/* Left Column — Hero + 3-Panel Safe Diff Diagram + Hairline VCP Ledger */}
        <section
          className="flex min-w-0 flex-col gap-4 lg:pr-6 xl:pr-8"
          aria-labelledby="inspector-heading"
        >
          <div className="flex flex-col gap-1">
            <h2
              id="inspector-heading"
              className="text-[30px] font-medium leading-[1.25] tracking-tight text-ink sm:text-[36px] lg:text-[40px] xl:text-[46px]"
            >
              {t("inspector.title")}
            </h2>
            <p className="text-[14px] leading-[1.6] text-ink-2 sm:text-[15px]">
              {t("inspector.subtitle")}
            </p>
          </div>

          {/* Safe 2-Tier VCP Diff + Hard Blocklist Diagram */}
          <div className="rounded-[14px] bg-well/85 p-3.5 text-ink">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px]">
              <span className="font-medium tracking-[0.04em] text-signal">
                SAFE 2-TIER VCP DIFF RECORDER · READ-ONLY
              </span>
              <span className="inline-flex items-center gap-1.5 text-lock">
                {scanning && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
                <span>
                  {scanning
                    ? t("inspectorUi.probing")
                    : snapAMs !== null
                      ? `Read-Only Scan · ${snapAMs} ms`
                      : t("inspectorUi.readyReadOnly")}
                </span>
              </span>
            </div>

            <div className="grid grid-cols-1 items-stretch gap-2.5 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.15fr)] xl:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.2fr)_minmax(0,0.95fr)]">
              {/* Snapshot A Box */}
              <div className="min-w-0 rounded-[8px] bg-bay p-2.5 font-mono text-[10px] leading-[1.7]">
                <div className="mb-1 text-[9px] tracking-[0.04em] text-ink-3">
                  SNAPSHOT A · BEFORE OSD
                </div>
                {scanningStep === "snapA" ? (
                  <InspectorScanSkeleton rows={4} />
                ) : snapA ? (
                  <>
                    <div className="truncate text-ink-2">
                      0x10 Bright : {snapA["0x10"] ? hex4(snapA["0x10"].current) : "--"}
                    </div>
                    <div className="truncate text-ink-2">
                      0x60 Input : {snapA["0x60"] ? hex4(snapA["0x60"].current) : "--"}
                    </div>
                    <div className="truncate text-ink-2">
                      {pbpVcpCode} PBP : {snapA[pbpVcpCode] ? hex4(snapA[pbpVcpCode].current) : "--"}
                    </div>
                    <div className="truncate text-ink-3">
                      {Object.keys(snapA).length} registers captured
                    </div>
                  </>
                ) : (
                  <div className="py-2 font-sans text-[11px] text-ink-3">
                    {t("inspectorUi.noSnapA")}
                  </div>
                )}
              </div>

              {/* DIFF Arrow */}
              <div className="hidden flex-col items-center justify-center font-mono text-[9px] text-signal sm:flex">
                <span>DIFF</span>
                <span className="text-[14px] leading-none">→</span>
              </div>

              {/* Snapshot B Delta Box */}
              <div className="min-w-0 rounded-[8px] border border-signal/70 bg-bay p-2.5 font-mono text-[10px] leading-[1.7]">
                <div className="mb-1 text-[9px] tracking-[0.04em] text-signal">
                  {diffs.length > 0
                    ? `SNAPSHOT B · DELTA FOUND (${diffs.length})`
                    : "SNAPSHOT B · DELTA"}
                </div>
                {scanningStep === "snapB" ? (
                  <InspectorScanSkeleton rows={4} />
                ) : diffs.length > 0 ? (
                  <>
                    {diffs.slice(0, 3).map((d, i) => (
                      <div
                        key={d.code}
                        className={`my-0.5 truncate rounded px-1.5 ${
                          i === 0 ? "bg-signal-dim text-signal" : "bg-lock-dim text-lock"
                        }`}
                      >
                        {d.code} : {d.before !== null ? hex2(d.before) : "--"} →{" "}
                        {d.after !== null ? hex2(d.after) : "--"}
                      </div>
                    ))}
                  </>
                ) : (
                  <div className="py-2 font-sans text-[11px] text-ink-3">
                    {snapA
                      ? t("inspectorUi.diffHint")
                      : t("inspectorUi.waitingBaseline")}
                  </div>
                )}
              </div>

              {/* Hard Blocklist Box */}
              <div className="min-w-0 rounded-[8px] bg-fault-dim p-2.5 font-mono text-[10px] leading-[1.7] sm:col-span-3 xl:col-span-1">
                <div className="mb-1 flex items-center justify-between gap-2 text-[9px] font-medium tracking-[0.06em]">
                  <span className="text-fault">HARD BLOCKLIST</span>
                  <span className="text-ink-3 xl:hidden">Blocked at Rust IPC</span>
                </div>
                <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 sm:grid-cols-4 xl:grid-cols-1">
                  <div className="truncate text-fault">0x04 Factory Rst</div>
                  <div className="truncate text-fault">0x05 Lum Reset</div>
                  <div className="truncate text-fault">0x08 Color Reset</div>
                  <div className="truncate text-fault">0xB0 Settings</div>
                </div>
                <div className="mt-0.5 hidden truncate text-[9px] text-ink-3 xl:block">
                  Blocked at Rust IPC
                </div>
              </div>
            </div>

            <div className="mt-2.5 truncate rounded-[7px] bg-chassis px-3 py-1.5 font-mono text-[10px] text-ink-3">
              {capsText
                ? `0xF3: ${capsText}`
                : `Profile: profiles/${profileId}.yaml · EDID ${edidPnp}`}
            </div>
          </div>

          {/* 4-Row Hairline VCP Register Ledger */}
          <div className="flex flex-col">
            <div className="flex items-center justify-between gap-3 border-b border-line py-2.5">
              <div className="min-w-0 font-mono">
                <div className="text-[13px] font-medium text-signal">
                  {t("inspectorUi.luminanceTitle")}
                </div>
                <div className="truncate text-[12px] text-ink-3">
                  {brightCur !== null
                    ? t("inspectorUi.luminanceSub", { cur: brightCur, max: brightMax ?? 100 })
                    : t("inspectorUi.waitingDdc")}
                </div>
              </div>
              <span
                className={`shrink-0 font-mono text-[12px] font-medium ${
                  brightCur !== null ? "text-lock" : "text-ink-3"
                }`}
              >
                {brightCur !== null
                  ? t("inspectorUi.live")
                  : "--"}
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 border-b border-line py-2.5">
              <div className="min-w-0 font-mono">
                <div className="text-[13px] font-medium text-signal">
                  {t("inspectorUi.inputTitle")}
                </div>
                <div className="truncate text-[12px] text-ink-3">{configuredInputsSummary}</div>
              </div>
              <span
                className={`shrink-0 font-mono text-[12px] font-medium ${
                  inputCur !== null ? "text-lock" : "text-ink-3"
                }`}
              >
                {inputCur !== null ? hex2(inputCur) : "--"}
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 border-b border-line py-2.5">
              <div className="min-w-0 font-mono">
                <div className="text-[13px] font-medium text-lock">
                  {t("inspectorUi.pbpModeTitle", { code: pbpVcpCode })}
                </div>
                <div className="truncate text-[12px] text-ink-3">
                  {t("inspectorUi.pbpCurrent", {
                    cur: pbpCur !== null ? hex4(pbpCur) : "--",
                    onText: pbpOnVal !== null ? t("inspectorUi.pbpOnSuffix", { val: pbpOnVal }) : "",
                  })}
                </div>
              </div>
              <span className="shrink-0 font-mono text-[12px] font-medium text-signal">
                {diffs.length > 0
                  ? `Diff +${diffs.length}`
                  : pbpOnVal !== null
                    ? t("inspectorUi.configured")
                    : "--"}
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 py-2.5">
              <div className="min-w-0 font-mono">
                <div className="text-[13px] font-medium text-ink">
                  {t("inspectorUi.pbpSwapTitle", { code: pbpSwapCode })}
                </div>
                <div className="truncate text-[12px] text-ink-3">
                  {t("inspectorUi.pbpSwapSub")}
                </div>
              </div>
              <span
                className={`shrink-0 font-mono text-[12px] font-medium ${
                  pbpSwapVal !== null ? "text-lock" : "text-ink-3"
                }`}
              >
                {pbpSwapVal !== null ? `=${pbpSwapVal}` : "--"}
              </span>
            </div>
          </div>

          {/* Animated Borderless Collapsible Raw VCP Console */}
          <div className="rounded-[14px] bg-well/85 p-3">
            <CollapsibleRow
              title={t("inspector.rawTitle")}
              leading={<Terminal className="h-4 w-4 shrink-0 text-signal" />}
              trailing={<span className="font-mono text-[11px] text-ink-3">MCCS v2.2a</span>}
              surfaceClass="bg-transparent px-1 py-1 hover:bg-bay/50"
            >
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap gap-1.5">
                  {VENDOR_CODES.map((code) => {
                    const v = state?.ddc?.values?.[code];
                    return (
                      <button
                        key={code}
                        type="button"
                        onClick={() => {
                          setRawCode(code);
                          setRawVal(v ? String(v.current) : "0");
                        }}
                        className="tactile rounded-[6px] bg-bay px-2 py-1 font-mono text-[11px] text-ink-2 hover:bg-keycap-hover hover:text-ink"
                      >
                        {code}={v ? v.current : "--"}
                      </button>
                    );
                  })}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <FieldInput
                    mono
                    value={rawCode}
                    onChange={(e) => setRawCode(e.target.value)}
                    placeholder="0x60"
                    aria-label="VCP Code"
                  />
                  <FieldInput
                    mono
                    value={rawVal}
                    onChange={(e) => setRawVal(e.target.value)}
                    placeholder="15"
                    aria-label="VCP Value"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={rawBusy !== null}
                    aria-busy={rawBusy === "get" || undefined}
                    onClick={handleRawGet}
                    className="tactile inline-flex h-10 items-center justify-center gap-2 rounded-[10px] bg-bay text-[13px] font-medium text-ink hover:bg-keycap-hover disabled:opacity-50"
                  >
                    {rawBusy === "get" && <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />}
                    <span>{t("inspector.getBtn")}</span>
                  </button>
                  <button
                    type="button"
                    disabled={rawBusy !== null}
                    aria-busy={rawBusy === "set" || undefined}
                    onClick={handleRawSet}
                    className="tactile inline-flex h-10 items-center justify-center gap-2 rounded-[10px] bg-signal text-[13px] font-semibold text-signal-fg hover:opacity-92 disabled:opacity-50"
                  >
                    {rawBusy === "set" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>{t("inspector.setBtn")}</span>
                  </button>
                </div>
                <pre className="panedeck-scroll max-h-32 overflow-auto rounded-[10px] bg-chassis p-3 pr-4 font-mono text-[11px] text-ink-2 whitespace-pre-wrap">
                  {rawBusy === "get" || rawBusy === "set" ? (
                    <InspectorScanSkeleton rows={3} />
                  ) : (
                    rawLog
                  )}
                </pre>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-ink-3">MCCS Capabilities (0xF3)</span>
                  <button
                    type="button"
                    disabled={rawBusy !== null}
                    aria-busy={rawBusy === "caps" || undefined}
                    onClick={handleLoadCaps}
                    className="tactile inline-flex items-center gap-1.5 rounded-[8px] bg-bay px-3 py-1.5 text-[12px] font-medium text-ink-2 hover:bg-keycap-hover hover:text-ink disabled:opacity-50"
                  >
                    {rawBusy === "caps" && (
                      <Loader2 className="h-3 w-3 animate-spin text-signal" />
                    )}
                    <span>{t("inspector.loadCaps")}</span>
                  </button>
                </div>
                {rawBusy === "caps" ? (
                  <div className="rounded-[10px] bg-chassis p-3">
                    <InspectorScanSkeleton rows={2} />
                  </div>
                ) : (
                  capsText && (
                    <pre className="panedeck-scroll max-h-28 overflow-auto rounded-[10px] bg-chassis p-3 pr-4 font-mono text-[11px] text-ink-2 break-all whitespace-pre-wrap">
                      {capsText}
                    </pre>
                  )
                )}
              </div>
            </CollapsibleRow>
          </div>
        </section>

        {/* Crisp 1px Vertical Rule */}
        <div
          className="hidden min-h-[420px] w-px self-stretch bg-line lg:block"
          aria-hidden="true"
        />

        {/* Right Column — Guided 3-Step Diff Recorder + YAML Preview + 2 Equal 48px CTAs */}
        <section className="flex min-w-0 flex-col gap-4 lg:pl-6 xl:pl-8">
          <div className="flex flex-col gap-1">
            <h3 className="text-[20px] font-medium leading-[1.4] text-ink">
              {t("inspectorUi.guidedTitle")}
            </h3>
            <p className="text-[13px] leading-[1.6] text-ink-3">{t("inspector.blocklistTitle")}</p>
          </div>

          <div className="flex flex-col">
            <button
              type="button"
              disabled={scanning}
              aria-busy={scanningStep === "snapA" || undefined}
              onClick={handleSnapA}
              className="tactile flex items-center justify-between gap-3 border-b border-line py-3 text-left hover:opacity-90 disabled:opacity-60"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-ink">{t("inspector.step1")}</div>
                <div className="text-[12px] text-ink-3">
                  {snapA
                    ? t("inspectorUi.readSummary", {
                        count: Object.keys(snapA).length,
                        msText: snapAMs !== null ? t("inspectorUi.readMsSuffix", { ms: snapAMs }) : "",
                      })
                    : t("inspectorUi.snapABefore")}
                </div>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[12px] font-medium text-lock">
                {scanningStep === "snapA" && <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />}
                <span>
                  {scanningStep === "snapA"
                    ? t("inspectorUi.reading")
                    : snapA
                      ? t("inspectorUi.captured")
                      : t("inspectorUi.capture")}
                </span>
              </span>
            </button>

            <div className="flex items-center justify-between gap-3 border-b border-line py-3">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-ink">{t("inspector.step2")}</div>
                <div className="text-[12px] text-ink-3">
                  {t("inspectorUi.step2Hint")}
                </div>
              </div>
              <span className="shrink-0 font-mono text-[12px] font-medium text-lock">
                {snapA ? t("inspectorUi.ready") : "--"}
              </span>
            </div>

            <button
              type="button"
              disabled={scanning || !snapA}
              aria-busy={scanningStep === "snapB" || undefined}
              onClick={handleSnapB}
              className="tactile flex items-center justify-between gap-3 py-3 text-left hover:opacity-90 disabled:opacity-60"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-ink">{t("inspector.step3")}</div>
                <div className="text-[12px] text-ink-3">
                  {diffs.length > 0
                    ? `${t("inspector.diffFound")}: ${diffs.map((d) => d.code).join(", ")}`
                    : t("inspectorUi.diffBefore")}
                </div>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[12px] font-medium text-signal">
                {scanningStep === "snapB" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>
                  {scanningStep === "snapB"
                    ? t("inspectorUi.diffing")
                    : diffs.length > 0
                      ? t("inspectorUi.matched")
                      : t("inspectorUi.diffB")}
                </span>
              </span>
            </button>
          </div>

          <div className="h-px w-full bg-line" />

          {/* Generated Community Profile (YAML) Band */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-medium text-ink-2">{t("inspector.yamlTitle")}</span>
              <div className="flex items-center gap-1.5">
                <a
                  href={buildGithubProfileIssueUrl()}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="tactile inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 font-mono text-[11px] text-signal hover:bg-well"
                >
                  <ExternalLink className="h-3 w-3" />
                  <span>{t("inspector.contributeBtn")}</span>
                </a>
                <button
                  type="button"
                  onClick={handleDownloadYaml}
                  className="tactile inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 font-mono text-[11px] text-ink-3 hover:bg-well hover:text-ink"
                >
                  <Download className="h-3 w-3" />
                  <span>.yaml</span>
                </button>
              </div>
            </div>
            <div className="rounded-[12px] bg-well p-4 font-mono text-[12px] leading-[1.75]">
              {yamlText ? (
                <pre className="panedeck-scroll max-h-36 overflow-auto pr-3 whitespace-pre-wrap text-ink-2">
                  {yamlText}
                </pre>
              ) : (
                <>
                  <div className="font-medium text-signal">
                    id: {profileId} · edid: {edidPnp}
                  </div>
                  <div className="text-ink">
                    {`pbp: { vcp: ${pbpVcpCode || "none"}, on: ${pbpOnVal ?? "--"}, off: ${pbpOffVal ?? "--"}, swap: ${pbpSwapCode || "none"}${pbpSwapVal !== null ? `=${pbpSwapVal}` : ""} }`}
                  </div>
                  <div className="text-ink-2">
                    {`inputs: ${configuredInputsSummary}`}
                  </div>
                  <div className="text-lock">
                    license: CC0-1.0 ·{" "}
                    {t("inspectorUi.profilesReady")}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* 2 Equal 48px Bottom CTAs (stacked on narrow mobile) */}
          <div className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={handleExportYaml}
              className="tactile inline-flex h-12 items-center justify-center gap-2 rounded-[10px] bg-ink px-4 text-[15px] font-medium text-ink-inverse hover:opacity-92"
            >
              {copiedYaml ? <Check className="h-4 w-4 text-lock" /> : <Copy className="h-4 w-4" />}
              <span>{t("inspector.copyYaml")}</span>
            </button>
            <button
              type="button"
              disabled={scanning}
              aria-busy={scanning || undefined}
              onClick={handleSnapA}
              className="tactile inline-flex h-12 items-center justify-center gap-2 rounded-[10px] bg-well px-4 text-[15px] font-medium text-ink hover:bg-keycap-hover disabled:opacity-50"
            >
              {scanning && <Loader2 className="h-4 w-4 animate-spin text-signal" />}
              <span>{t("inspector.snapABtn")}</span>
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
