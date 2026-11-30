import * as Tabs from "@radix-ui/react-tabs";
import { Loader2, RotateCcw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { useI18n } from "../../i18n";
import type { DiscoveredPeer, PublicMonitorConfig } from "../../lib/api";
import { COLLAPSE_TRANSITION } from "../../lib/motion";
import {
  CollapsibleRow,
  FieldInput,
  SettingSection,
} from "../ui/FieldPrimitives";
import { SelectField, type SelectOption } from "../ui/SelectField";
import { SettingToggleRow } from "../ui/ToggleSwitch";

export interface ModesSettingsTabProps {
  tabDir: number;
  config: PublicMonitorConfig;
  primaryLabel: string;
  peerLabel: string;
  inputOptions: SelectOption[];
  bounceOptions: SelectOption[];
  smartImageOptions: SelectOption[];
  colorTempOptions: SelectOption[];
  macLabel: string;
  setMacLabel: (v: string) => void;
  macInput: string;
  setMacInput: (v: string) => void;
  macBounce: string;
  setMacBounce: (v: string) => void;
  macBright: string;
  setMacBright: (v: string) => void;
  macSmart: string;
  setMacSmart: (v: string) => void;
  macColor: string;
  setMacColor: (v: string) => void;
  macUsbVcp: string;
  setMacUsbVcp: (v: string) => void;
  macUsbVal: string;
  setMacUsbVal: (v: string) => void;
  winLabel: string;
  setWinLabel: (v: string) => void;
  winInput: string;
  setWinInput: (v: string) => void;
  winBounce: string;
  setWinBounce: (v: string) => void;
  winBright: string;
  setWinBright: (v: string) => void;
  winSmart: string;
  setWinSmart: (v: string) => void;
  winColor: string;
  setWinColor: (v: string) => void;
  winUsbVcp: string;
  setWinUsbVcp: (v: string) => void;
  winUsbVal: string;
  setWinUsbVal: (v: string) => void;
  peerEnabled: boolean;
  setPeerEnabled: (v: boolean) => void;
  peerUrl: string;
  setPeerUrl: (v: string) => void;
  peerToken: string;
  setPeerToken: (v: string) => void;
  discoveringPeers: boolean;
  discoveredPeers: DiscoveredPeer[];
  onDiscoverPeers: () => Promise<void>;
  resetting: boolean;
  onResetDisplayDefaults: () => Promise<void>;
}

export function ModesSettingsTab({
  tabDir,
  config,
  primaryLabel,
  peerLabel,
  inputOptions,
  bounceOptions,
  smartImageOptions,
  colorTempOptions,
  macLabel,
  setMacLabel,
  macInput,
  setMacInput,
  macBounce,
  setMacBounce,
  macBright,
  setMacBright,
  macSmart,
  setMacSmart,
  macColor,
  setMacColor,
  macUsbVcp,
  setMacUsbVcp,
  macUsbVal,
  setMacUsbVal,
  winLabel,
  setWinLabel,
  winInput,
  setWinInput,
  winBounce,
  setWinBounce,
  winBright,
  setWinBright,
  winSmart,
  setWinSmart,
  winColor,
  setWinColor,
  winUsbVcp,
  setWinUsbVcp,
  winUsbVal,
  setWinUsbVal,
  peerEnabled,
  setPeerEnabled,
  peerUrl,
  setPeerUrl,
  peerToken,
  setPeerToken,
  discoveringPeers,
  discoveredPeers,
  onDiscoverPeers,
  resetting,
  onResetDisplayDefaults,
}: ModesSettingsTabProps) {
  const { t } = useI18n();
  const [confirmReset, setConfirmReset] = useState(false);

  return (
    <Tabs.Content value="modes" className="outline-none">
      <div
        key="tab-modes"
        className={`flex flex-col gap-5 ${tabDir >= 0 ? "view-enter-right" : "view-enter-left"}`}
      >
        <SettingSection title={`${primaryLabel} (Primary Host)`} accent="signal">
          <div className="flex flex-col gap-3 py-1">
            <FieldInput
              label={t("settingsDlg.primaryLabel")}
              value={macLabel}
              onChange={(e) => setMacLabel(e.target.value)}
              placeholder="Primary Host"
            />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <SelectField
                label={t("settingsDlg.primaryInput")}
                value={macInput}
                onValueChange={setMacInput}
                options={inputOptions}
              />
              <SelectField
                label={t("settingsDlg.usbBounce")}
                value={macBounce}
                onValueChange={setMacBounce}
                options={bounceOptions}
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <FieldInput
                label={t("settingsDlg.brightness")}
                type="number"
                mono
                min={0}
                max={100}
                value={macBright}
                onChange={(e) => setMacBright(e.target.value)}
                placeholder={t("settingsDlg.keep")}
              />
              <SelectField
                label="SmartImage"
                value={macSmart}
                onValueChange={setMacSmart}
                options={smartImageOptions}
              />
              <SelectField
                label={t("settingsDlg.colorTemp")}
                value={macColor}
                onValueChange={setMacColor}
                options={colorTempOptions}
              />
            </div>
            <CollapsibleRow
              title={t("settingsDlg.primaryUsbVcpTitle")}
              subtitle={t("settingsDlg.primaryUsbVcpSub")}
            >
              <div className="grid grid-cols-2 gap-2.5">
                <FieldInput
                  mono
                  value={macUsbVcp}
                  onChange={(e) => setMacUsbVcp(e.target.value)}
                  placeholder="USB VCP (e.g. 0xE7)"
                />
                <FieldInput
                  mono
                  value={macUsbVal}
                  onChange={(e) => setMacUsbVal(e.target.value)}
                  placeholder="Value (e.g. 1)"
                />
              </div>
            </CollapsibleRow>
          </div>
        </SettingSection>

        <SettingSection title={`${peerLabel} (Peer Input)`} accent="signal">
          <div className="flex flex-col gap-3 py-1">
            <FieldInput
              label={t("settingsDlg.peerLabel")}
              value={winLabel}
              onChange={(e) => setWinLabel(e.target.value)}
              placeholder="Peer Host"
            />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <SelectField
                label="Input Source (0x60)"
                value={winInput}
                onValueChange={setWinInput}
                options={inputOptions}
              />
              <SelectField
                label={t("settingsDlg.peerBounce")}
                value={winBounce}
                onValueChange={setWinBounce}
                options={bounceOptions}
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <FieldInput
                label={t("settingsDlg.brightness")}
                type="number"
                mono
                min={0}
                max={100}
                value={winBright}
                onChange={(e) => setWinBright(e.target.value)}
                placeholder={t("settingsDlg.keep")}
              />
              <SelectField
                label="SmartImage"
                value={winSmart}
                onValueChange={setWinSmart}
                options={smartImageOptions}
              />
              <SelectField
                label={t("settingsDlg.colorTemp")}
                value={winColor}
                onValueChange={setWinColor}
                options={colorTempOptions}
              />
            </div>
            <CollapsibleRow
              title={t("settingsDlg.peerUsbVcpTitle")}
              subtitle={t("settingsDlg.peerUsbVcpSub")}
            >
              <div className="grid grid-cols-2 gap-2.5">
                <FieldInput
                  mono
                  value={winUsbVcp}
                  onChange={(e) => setWinUsbVcp(e.target.value)}
                  placeholder="USB VCP (e.g. 0xE7)"
                />
                <FieldInput
                  mono
                  value={winUsbVal}
                  onChange={(e) => setWinUsbVal(e.target.value)}
                  placeholder="Value (e.g. 2)"
                />
              </div>
            </CollapsibleRow>
          </div>
        </SettingSection>

        <SettingSection title={t("settingsDlg.peerRelaySection")} accent="neutral">
          <SettingToggleRow
            title={t("settingsDlg.peerRelayEnableTitle")}
            description={t("settingsDlg.peerRelayEnableDesc")}
            checked={peerEnabled}
            onCheckedChange={setPeerEnabled}
            tone="signal"
          />
          <AnimatePresence initial={false}>
            {peerEnabled && (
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
                    label="Relay URL"
                    type="url"
                    mono
                    value={peerUrl}
                    onChange={(e) => setPeerUrl(e.target.value)}
                    placeholder="http://peer-host.local:3850"
                  />
                  <FieldInput
                    label="Relay Token"
                    type="password"
                    mono
                    value={peerToken}
                    onChange={(e) => setPeerToken(e.target.value)}
                    placeholder={
                      config.peerRelay.hasToken
                        ? t("settingsDlg.tokenSavedPlaceholder")
                        : t("settingsDlg.tokenOptionalPlaceholder")
                    }
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-2">
                  <button
                    type="button"
                    disabled={discoveringPeers}
                    onClick={() => void onDiscoverPeers()}
                    className="tactile inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-well px-3 text-[12px] font-medium text-ink hover:bg-keycap-hover disabled:opacity-50"
                  >
                    {discoveringPeers && <Loader2 className="h-3 w-3 animate-spin text-signal" />}
                    <span>{t("peer.scanLan")}</span>
                  </button>
                  {discoveredPeers.map((p) => (
                    <button
                      key={p.url}
                      type="button"
                      onClick={() => setPeerUrl(p.url)}
                      className="tactile inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-line bg-bay px-2.5 font-mono text-[11px] text-ink hover:border-signal"
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-lock" />
                      <span>{p.name} · {p.url}</span>
                    </button>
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
                  <button
                    type="button"
                    disabled={resetting}
                    aria-busy={resetting || undefined}
                    onClick={() => {
                      setConfirmReset(false);
                      void onResetDisplayDefaults();
                    }}
                    className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[8px] bg-fault-dim px-3 text-[12.5px] font-semibold text-fault hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-fault/60 disabled:opacity-50 sm:min-h-[36px]"
                  >
                    {resetting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {resetting ? t("settingsDlg.resetBusy") : t("settingsDlg.resetConfirmBtn")}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={resetting}
                    onClick={() => setConfirmReset(false)}
                    className="tactile inline-flex min-h-[40px] items-center rounded-[8px] bg-bay px-3 text-[12.5px] text-ink-2 hover:bg-keycap-hover hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-50 sm:min-h-[36px]"
                  >
                    {t("settingsDlg.resetCancelBtn")}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={resetting}
                  aria-busy={resetting || undefined}
                  onClick={() => setConfirmReset(true)}
                  className="tactile inline-flex min-h-[40px] items-center gap-1.5 rounded-[8px] bg-bay px-3 text-[12.5px] font-medium text-ink hover:bg-keycap-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-signal/60 disabled:opacity-50 sm:min-h-[36px]"
                >
                  {resetting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-signal" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5 text-ink-2" />
                  )}
                  <span>{resetting ? t("settingsDlg.resetBusy") : t("settingsDlg.resetBtn")}</span>
                </button>
              )}
            </div>
          </div>
        </SettingSection>
      </div>
    </Tabs.Content>
  );
}
