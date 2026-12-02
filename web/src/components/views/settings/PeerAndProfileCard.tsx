import { RotateCcw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { useI18n } from "../../../i18n";
import type { PublicMonitorConfig } from "../../../lib/api";
import { COLLAPSE_TRANSITION } from "../../../lib/motion";
import { ActionButton } from "../../ui/Button";
import { FieldInput, SettingSection } from "../../ui/FieldPrimitives";
import { SettingToggleRow } from "../../ui/ToggleSwitch";
import type { SettingsFormHandle } from "./useSettingsForm";

interface PeerAndProfileCardProps {
  form: SettingsFormHandle;
  config: PublicMonitorConfig;
}

export function PeerAndProfileCard({ form, config }: PeerAndProfileCardProps) {
  const { t } = useI18n();
  const [confirmReset, setConfirmReset] = useState(false);

  return (
    <div className="flex flex-col gap-5">
      <SettingSection title={t("settingsDlg.primaryRelaySection")} accent="neutral">
        <SettingToggleRow
          title={t("settingsDlg.primaryRelayEnableTitle")}
          description={t("settingsDlg.primaryRelayEnableDesc")}
          checked={form.primaryRelayEnabled}
          onCheckedChange={form.setPrimaryRelayEnabled}
          tone="signal"
        />
        <AnimatePresence initial={false}>
          {form.primaryRelayEnabled && (
            <motion.div
              key="primary-relay-fields"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={COLLAPSE_TRANSITION}
              className="overflow-hidden"
            >
              <div className="grid grid-cols-1 gap-3 pt-2 pb-1 sm:grid-cols-2">
                <FieldInput
                  label={t("settingsDlg.primaryNodeUrl")}
                  type="url"
                  mono
                  value={form.primaryRelayUrl}
                  onChange={(e) => form.setPrimaryRelayUrl(e.target.value)}
                  placeholder="http://primary-host.local:3850"
                />
                <FieldInput
                  label={t("settingsDlg.primaryNodeToken")}
                  type="password"
                  mono
                  value={form.primaryRelayToken}
                  onChange={(e) => form.setPrimaryRelayToken(e.target.value)}
                  placeholder={
                    config.primaryRelay?.hasToken
                      ? t("settingsDlg.tokenSavedPlaceholder")
                      : t("settingsDlg.tokenOptionalPlaceholder")
                  }
                />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </SettingSection>

      <SettingSection title={t("settingsDlg.peerRelaySection")} accent="neutral">
        <SettingToggleRow
          title={t("settingsDlg.peerRelayEnableTitle")}
          description={t("settingsDlg.peerRelayEnableDesc")}
          checked={form.peerEnabled}
          onCheckedChange={form.setPeerEnabled}
          tone="signal"
        />
        <AnimatePresence initial={false}>
          {form.peerEnabled && (
            <motion.div
              key="peer-relay-fields"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={COLLAPSE_TRANSITION}
              className="overflow-hidden"
            >
              <div className="grid grid-cols-1 gap-3 pt-2 pb-1 sm:grid-cols-2">
                <FieldInput
                  label={t("settingsDlg.peerRelayUrl")}
                  type="url"
                  mono
                  value={form.peerUrl}
                  onChange={(e) => form.setPeerUrl(e.target.value)}
                  placeholder="http://peer-host.local:3850"
                />
                <FieldInput
                  label={t("settingsDlg.peerRelayToken")}
                  type="password"
                  mono
                  value={form.peerToken}
                  onChange={(e) => form.setPeerToken(e.target.value)}
                  placeholder={
                    config.peerRelay.hasToken
                      ? t("settingsDlg.tokenSavedPlaceholder")
                      : t("settingsDlg.tokenOptionalPlaceholder")
                  }
                />
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-2">
                <ActionButton
                  variant="bay"
                  size="xs"
                  loading={form.discoveringPeers}
                  onClick={() => void form.handleDiscoverPeers()}
                  className="px-3 text-ink"
                >
                  <span>{t("peer.scanLan")}</span>
                </ActionButton>
                {form.discoveredPeers.map((p) => (
                  <ActionButton
                    key={p.url}
                    variant="bay"
                    size="xs"
                    onClick={() => form.setPeerUrl(p.url)}
                    className="px-2.5 font-mono text-[11px] hover:text-signal"
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-lock" />
                    <span>
                      {p.name} · {p.url}
                    </span>
                  </ActionButton>
                ))}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </SettingSection>

      <SettingSection title={t("settingsDlg.resetSectionTitle")} accent="neutral">
        <div className="flex flex-col gap-3 py-1.5">
          <p className="text-[12px] leading-[1.5] text-ink-3">
            {t("settingsDlg.resetSectionDesc", { profile: config.profileId || "generic-mccs" })}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {confirmReset ? (
              <>
                <ActionButton
                  variant="fault-soft"
                  size="sm"
                  loading={form.resetting}
                  onClick={() => {
                    setConfirmReset(false);
                    void form.handleResetDisplayDefaults();
                  }}
                  className="min-h-[40px] sm:min-h-[36px]"
                >
                  {!form.resetting && <RotateCcw className="h-3.5 w-3.5" />}
                  <span>
                    {form.resetting ? t("settingsDlg.resetBusy") : t("settingsDlg.resetConfirmBtn")}
                  </span>
                </ActionButton>
                <ActionButton
                  variant="bay"
                  size="sm"
                  disabled={form.resetting}
                  onClick={() => setConfirmReset(false)}
                  className="min-h-[40px] text-ink-2 hover:text-ink sm:min-h-[36px]"
                >
                  {t("settingsDlg.resetCancelBtn")}
                </ActionButton>
              </>
            ) : (
              <ActionButton
                variant="bay"
                size="sm"
                loading={form.resetting}
                onClick={() => setConfirmReset(true)}
                className="min-h-[40px] sm:min-h-[36px]"
              >
                {!form.resetting && <RotateCcw className="h-3.5 w-3.5 text-ink-2" />}
                <span>
                  {form.resetting ? t("settingsDlg.resetBusy") : t("settingsDlg.resetBtn")}
                </span>
              </ActionButton>
            )}
          </div>
        </div>
      </SettingSection>
    </div>
  );
}
