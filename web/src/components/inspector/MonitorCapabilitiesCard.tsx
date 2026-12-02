import { useI18n } from "../../i18n";

interface MonitorCapabilitiesCardProps {
  brightCur: number | null;
  brightMax: number | null;
  inputCur: number | null;
  configuredInputsSummary: string;
  pbpVcpCode: string;
  pbpCur: number | null;
  pbpOnVal: number | null;
  pbpSwapCode: string;
  pbpSwapVal: number | null;
  diffCount: number;
}

const hex4 = (n: number) => `0x${n.toString(16).toUpperCase().padStart(4, "0")}`;
const hex2 = (n: number) => `0x${n.toString(16).toUpperCase().padStart(2, "0")}`;

export function MonitorCapabilitiesCard({
  brightCur,
  brightMax,
  inputCur,
  configuredInputsSummary,
  pbpVcpCode,
  pbpCur,
  pbpOnVal,
  pbpSwapCode,
  pbpSwapVal,
  diffCount,
}: MonitorCapabilitiesCardProps) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/55 px-3.5 py-2.5">
        <div className="min-w-0 font-mono">
          <div className="text-[13px] font-medium text-signal">
            {t("inspectorUi.luminanceTitle")}
          </div>
          <div className="truncate text-[12px] text-ink-3 tabular-nums">
            {brightCur !== null
              ? t("inspectorUi.luminanceSub", { cur: brightCur, max: brightMax ?? 100 })
              : t("inspectorUi.waitingDdc")}
          </div>
        </div>
        <span
          className={`shrink-0 font-mono text-[12px] font-medium tabular-nums ${
            brightCur !== null ? "text-lock" : "text-ink-3"
          }`}
        >
          {brightCur !== null ? t("inspectorUi.live") : "--"}
        </span>
      </div>

      <div className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/55 px-3.5 py-2.5">
        <div className="min-w-0 font-mono">
          <div className="text-[13px] font-medium text-signal">{t("inspectorUi.inputTitle")}</div>
          <div className="truncate text-[12px] text-ink-3">{configuredInputsSummary}</div>
        </div>
        <span
          className={`shrink-0 font-mono text-[12px] font-medium tabular-nums ${
            inputCur !== null ? "text-lock" : "text-ink-3"
          }`}
        >
          {inputCur !== null ? hex2(inputCur) : "--"}
        </span>
      </div>

      <div className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/55 px-3.5 py-2.5">
        <div className="min-w-0 font-mono">
          <div className="text-[13px] font-medium text-lock">
            {t("inspectorUi.pbpModeTitle", { code: pbpVcpCode })}
          </div>
          <div className="truncate text-[12px] text-ink-3 tabular-nums">
            {t("inspectorUi.pbpCurrent", {
              cur: pbpCur !== null ? hex4(pbpCur) : "--",
              onText: pbpOnVal !== null ? t("inspectorUi.pbpOnSuffix", { val: pbpOnVal }) : "",
            })}
          </div>
        </div>
        <span className="shrink-0 font-mono text-[12px] font-medium text-signal tabular-nums">
          {diffCount > 0
            ? `Diff +${diffCount}`
            : pbpOnVal !== null
              ? t("inspectorUi.configured")
              : "--"}
        </span>
      </div>

      <div className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/55 px-3.5 py-2.5">
        <div className="min-w-0 font-mono">
          <div className="text-[13px] font-medium text-ink">
            {t("inspectorUi.pbpSwapTitle", { code: pbpSwapCode })}
          </div>
          <div className="truncate text-[12px] text-ink-3">{t("inspectorUi.pbpSwapSub")}</div>
        </div>
        <span
          className={`shrink-0 font-mono text-[12px] font-medium tabular-nums ${
            pbpSwapVal !== null ? "text-lock" : "text-ink-3"
          }`}
        >
          {pbpSwapVal !== null ? `=${pbpSwapVal}` : "--"}
        </span>
      </div>
    </div>
  );
}
