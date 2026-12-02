import { Check, ClipboardPaste, Copy, QrCode, Terminal } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useI18n } from "../../i18n";
import { ActionButton } from "../ui/Button";
import { CollapsibleRow, FieldInput } from "../ui/FieldPrimitives";

interface PairCodeFormProps {
  pairCode: string;
  onPairCodeChange: (next: string) => void;
  submitting: boolean;
  loading: boolean;
  secondaryEmphasis?: boolean;
  onExchange: (rawCode: string) => Promise<void>;
  onError: (message: string) => void;
}

type CliMode = "cli" | "source";

const IS_DEV_MODE =
  typeof import.meta !== "undefined" &&
  Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);

export function PairCodeForm({
  pairCode,
  onPairCodeChange,
  submitting,
  loading,
  secondaryEmphasis = false,
  onExchange,
  onError,
}: PairCodeFormProps) {
  const { t } = useI18n();
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [cliMode, setCliMode] = useState<CliMode>(IS_DEV_MODE ? "source" : "cli");

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(cmd);
      setTimeout(() => setCopiedCmd((prev) => (prev === cmd ? null : prev)), 1800);
    } catch {
      toast.error(t("lock.clipboardBlocked"));
    }
  };

  const handlePaste = async () => {
    try {
      const clip = (await navigator.clipboard.readText()).trim();
      const m = /#pair=([A-Za-z0-9-]+)/.exec(clip);
      const extracted = (m?.[1] ?? clip).toUpperCase();
      onPairCodeChange(extracted);
      if (extracted.replace(/-/g, "").length >= 10) {
        void onExchange(extracted);
      }
    } catch {
      onError(t("lock.clipboardReadDenied"));
    }
  };

  const canSubmit = !submitting && Boolean(pairCode.trim());
  const commands =
    cliMode === "source"
      ? [
          { label: "bun run pair", note: t("signin.pairNote") },
          { label: "bun run open", note: t("signin.openNote") },
        ]
      : [
          { label: "panedeck pair", note: t("signin.pairNote") },
          { label: "panedeck open", note: t("signin.openNote") },
        ];

  return (
    <div className="flex flex-col gap-4">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void onExchange(pairCode);
        }}
        className="flex flex-col gap-3"
      >
        <FieldInput
          id="pair-code-input"
          label={t("signin.codeLabel")}
          type="text"
          mono
          value={pairCode}
          onChange={(e) => onPairCodeChange(e.target.value.toUpperCase())}
          autoComplete="one-time-code"
          autoCapitalize="characters"
          autoCorrect="off"
          enterKeyHint="go"
          spellCheck={false}
          disabled={submitting}
          placeholder="K7M2-9X4P-3Q8R"
          inputClassName="text-[14px] tracking-[0.08em] placeholder:tracking-normal"
          trailing={
            <ActionButton
              variant="well"
              size="xs"
              disabled={submitting}
              onClick={() => void handlePaste()}
              className="h-7 min-h-[28px] px-2.5 text-[11.5px] text-ink-2 hover:text-ink"
            >
              <ClipboardPaste className="h-3.5 w-3.5" />
              <span>{t("signin.paste")}</span>
            </ActionButton>
          }
        />

        <ActionButton
          type="submit"
          variant={canSubmit ? (secondaryEmphasis ? "ink" : "signal") : "bay"}
          size="lg"
          disabled={!canSubmit}
          loading={loading}
          className="h-11 w-full text-[14.5px]"
        >
          {!loading && <QrCode className="h-4 w-4" />}
          <span>{loading ? t("signin.pairing") : t("signin.pairBtn")}</span>
        </ActionButton>
      </form>

      <CollapsibleRow
        title={t("signin.cliHelpTitle")}
        subtitle={t("signin.cliHelpSub")}
        leading={<Terminal className="h-4 w-4 shrink-0 text-ink-3" />}
        surfaceClass="bg-bay/65 hover:bg-keycap-hover"
      >
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <span className="text-[11px] font-medium text-ink-3">
              {cliMode === "source" ? t("signin.cliModeSource") : t("signin.cliModeInstalled")}
            </span>
            <div className="inline-flex rounded-[8px] bg-chassis/75 p-0.5">
              {(["cli", "source"] as const).map((mode) => (
                <ActionButton
                  key={mode}
                  variant={cliMode === mode ? "bay" : "ghost"}
                  size="xs"
                  onClick={() => setCliMode(mode)}
                  className={`h-6 min-h-[24px] rounded-[6px] px-2 font-mono text-[10.5px] ${
                    cliMode === mode ? "text-ink" : "text-ink-3 hover:text-ink"
                  }`}
                >
                  {mode === "cli" ? "panedeck" : "bun run"}
                </ActionButton>
              ))}
            </div>
          </div>

          {commands.map(({ label, note }) => (
            <div
              key={label}
              className="flex items-center justify-between gap-3 rounded-[10px] bg-chassis/75 px-3.5 py-2.5"
            >
              <div className="min-w-0">
                <div className="select-all font-mono text-[12.5px] font-medium text-ink">
                  {label}
                </div>
                <div className="text-[11.5px] leading-[1.45] text-ink-3">{note}</div>
              </div>
              <ActionButton
                variant="bay"
                size="xs"
                onClick={() => void copyCommand(label)}
                className="h-8 min-h-[32px] w-[82px] shrink-0 text-ink-2 hover:text-ink"
              >
                {copiedCmd === label ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-lock" />
                    <span className="text-lock">{t("signin.copied")}</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 text-ink-2" />
                    <span>{t("signin.copy")}</span>
                  </>
                )}
              </ActionButton>
            </div>
          ))}
        </div>
      </CollapsibleRow>
    </div>
  );
}
