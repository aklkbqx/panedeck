import type { AppContext } from "../context";
import { buildStateSnapshot } from "../state-snapshot-service";

export async function handleStateQuery(
  ctx: AppContext,
  query: Record<string, string | undefined>
) {
  const full = query.full === "1";
  const forceFreshDdc = query.fresh === "1";
  const svc = typeof query.service === "string" && /^\d+$/.test(query.service) ? query.service : "";
  // Treat explicit ?service=0 identically to the primary default query for cache/inflight coalescing.
  const canonicalSvc = svc === "0" ? "" : svc;
  const stateKey = `${full ? "full" : "fast"}:${canonicalSvc}`;
  const inflightKey = forceFreshDdc ? `fresh:${stateKey}` : stateKey;
  const existing = ctx.runtime.inflightState.get(inflightKey);
  if (existing) return existing;

  const task = buildStateSnapshot(ctx, { full, forceFreshDdc, svc, stateKey });
  ctx.runtime.inflightState.set(inflightKey, task as Promise<Record<string, unknown>>);
  try {
    return await task;
  } finally {
    ctx.runtime.inflightState.delete(inflightKey);
  }
}
