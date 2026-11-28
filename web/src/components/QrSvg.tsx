import { useMemo } from "react";
import { encode } from "uqr";

export function QrSvg({ text, size = 184, label }: { text: string; size?: number; label: string }) {
  const { d, n } = useMemo(() => {
    const qr = encode(text, { ecc: "M", border: 2 });
    let path = "";
    qr.data.forEach((row, y) => row.forEach((on, x) => on && (path += `M${x} ${y}h1v1h-1z`)));
    return { d: path, n: qr.size };
  }, [text]);

  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${n} ${n}`}
      shapeRendering="crispEdges"
      style={{ width: size, maxWidth: "100%" }}
      className="h-auto max-w-full rounded-xl bg-white p-1.5 text-black shadow-sm"
    >
      <path d={d} fill="currentColor" />
    </svg>
  );
}
