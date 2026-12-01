/**
 * Exact 480x290 vector schematic with gentle animated FIDO2 LAN signal dashes.
 */
export function SignInHostDiagram({ hostLabel }: { hostLabel: string }) {
  return (
    <svg
      viewBox="0 0 480 290"
      className="h-auto w-full select-none"
      fill="none"
      role="img"
      aria-label="Local LAN Zero-Cloud architecture"
    >
      {/* Outer Chassis Card */}
      <rect
        x="0.5"
        y="0.5"
        width="479"
        height="289"
        rx="16"
        fill="var(--well)"
        stroke="var(--line)"
      />

      {/* Top Status Strip */}
      <circle cx="28" cy="27" r="4" fill="var(--lock)" className="status-pulse" />
      <text
        x="40"
        y="31"
        fill="var(--ink-2)"
        fontFamily="var(--font-mono)"
        fontSize="10.5"
        fontWeight="500"
        letterSpacing="0.06em"
      >
        LOCAL LAN · ZERO-CLOUD HOST
      </text>
      <text
        x="452"
        y="31"
        textAnchor="end"
        fill="var(--ink-3)"
        fontFamily="var(--font-mono)"
        fontSize="10.5"
      >
        {hostLabel}
      </text>

      {/* Left Monitor Silhouette + Stand */}
      <rect
        x="28"
        y="58"
        width="214"
        height="110"
        rx="12"
        fill="var(--bay)"
        stroke="var(--line)"
      />
      <rect
        x="38"
        y="68"
        width="93"
        height="72"
        rx="7"
        fill="var(--chassis)"
        stroke="var(--signal-border)"
      />
      <rect x="46" y="78" width="22" height="3.5" rx="1.75" fill="var(--signal)" />
      <text
        x="46"
        y="106"
        fill="var(--ink)"
        fontFamily="var(--font-sans)"
        fontSize="12"
        fontWeight="500"
      >
        Host A
      </text>
      <text x="46" y="122" fill="var(--ink-3)" fontFamily="var(--font-mono)" fontSize="9.5">
        macOS · DDC
      </text>

      <rect
        x="139"
        y="68"
        width="93"
        height="72"
        rx="7"
        fill="var(--chassis)"
        stroke="var(--line)"
      />
      <rect x="147" y="78" width="22" height="3.5" rx="1.75" fill="var(--lock)" />
      <text
        x="147"
        y="106"
        fill="var(--ink)"
        fontFamily="var(--font-sans)"
        fontSize="12"
        fontWeight="500"
      >
        Host B
      </text>
      <text x="147" y="122" fill="var(--ink-3)" fontFamily="var(--font-mono)" fontSize="9.5">
        Win/Linux
      </text>

      {/* Monitor chin LED bar + plinth stand */}
      <rect x="112" y="151" width="46" height="4" rx="2" fill="var(--line-2)" />
      <rect x="104" y="168" width="62" height="7" rx="3" fill="var(--line)" />

      {/* Animated Dashed Signal Link + FIDO2 60-bit QR Pill */}
      <line
        x1="242"
        y1="113"
        x2="262"
        y2="113"
        stroke="var(--signal)"
        strokeWidth="1.5"
        strokeDasharray="3 3"
        className="signal-dash-flow"
      />
      <rect
        x="262"
        y="94"
        width="60"
        height="38"
        rx="9"
        fill="var(--signal-dim)"
        stroke="var(--signal-border)"
      />
      <text
        x="292"
        y="110"
        textAnchor="middle"
        fill="var(--signal)"
        fontFamily="var(--font-mono)"
        fontSize="10"
        fontWeight="600"
      >
        FIDO2
      </text>
      <text
        x="292"
        y="123"
        textAnchor="middle"
        fill="var(--signal)"
        fontFamily="var(--font-mono)"
        fontSize="8.5"
      >
        60-bit QR
      </text>
      <line
        x1="322"
        y1="113"
        x2="342"
        y2="113"
        stroke="var(--signal)"
        strokeWidth="1.5"
        strokeDasharray="3 3"
        className="signal-dash-flow"
      />

      {/* Right Vertical Smartphone Silhouette */}
      <rect
        x="342"
        y="54"
        width="110"
        height="142"
        rx="16"
        fill="var(--bay)"
        stroke="var(--line)"
      />
      <rect
        x="356"
        y="68"
        width="82"
        height="30"
        rx="7"
        fill="var(--chassis)"
        stroke="var(--line)"
      />
      <line
        x1="364"
        y1="83"
        x2="430"
        y2="83"
        stroke="var(--line-2)"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <rect x="387" y="80" width="20" height="5" rx="2.5" fill="var(--signal)" />

      {/* Centered QR Icon Box */}
      <rect
        x="373"
        y="109"
        width="48"
        height="48"
        rx="9"
        fill="var(--chassis)"
        stroke="var(--line)"
      />
      <rect x="383" y="119" width="11" height="11" rx="2" fill="var(--ink)" />
      <rect x="400" y="119" width="11" height="11" rx="2" fill="var(--signal)" />
      <rect x="383" y="136" width="11" height="11" rx="2" fill="var(--ink)" />
      <rect x="400" y="136" width="11" height="11" rx="2" fill="var(--lock)" />
      <rect x="394" y="130" width="6" height="6" rx="1.5" fill="var(--ink-3)" />

      <text
        x="397"
        y="180"
        textAnchor="middle"
        fill="var(--lock)"
        fontFamily="var(--font-mono)"
        fontSize="9.5"
      >
        Paired · LAN
      </text>

      {/* Bottom 2-line Protocol Strip */}
      <rect
        x="28"
        y="218"
        width="424"
        height="48"
        rx="9"
        fill="var(--chassis)"
        stroke="var(--line)"
      />
      <text
        x="42"
        y="238"
        fill="var(--ink-2)"
        fontFamily="var(--font-mono)"
        fontSize="10.5"
        fontWeight="500"
      >
        HttpOnly SameSite=Strict · Origin/Host Guard
      </text>
      <text x="42" y="254" fill="var(--ink-3)" fontFamily="var(--font-mono)" fontSize="9.5">
        Zero cloud relay · Step-Up 10m · Tiered Local / LAN / Tunnel Auth
      </text>
    </svg>
  );
}
