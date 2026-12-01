import { useI18n } from "../../i18n";
import { useConsoleTelemetry } from "../../state";
import { ActivityLogsPanel } from "../ActivityLogsPanel";
import { ViewHeader } from "./ViewHeader";

export function ActivityLogsView() {
  const { t } = useI18n();
  const { latestLogEntry } = useConsoleTelemetry();

  return (
    <div className="view-enter-up flex min-h-0 flex-1 flex-col gap-5">
      <ViewHeader title={t("logs.title")} description={t("logs.subtitle")} />
      <ActivityLogsPanel active latestEntry={latestLogEntry} fullHeight hideHeader />
    </div>
  );
}
