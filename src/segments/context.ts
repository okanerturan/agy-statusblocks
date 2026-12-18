import type { AgyStatusData, Segment } from '../types.js';
import { color, c, visibleLength, pctColor, renderBar } from '../colors.js';

function formatTokens(n: number): string {
  const safe = Math.max(0, Math.round(n || 0));
  if (safe >= 999500) return `${(safe / 1000000).toFixed(1)}M`;
  if (safe >= 1000) return `${Math.round(safe / 1000)}K`;
  return String(safe);
}

function matchesRawTotal(tokens: number, rawTotal: number, rawPct: number): boolean {
  if (tokens <= 0 || rawTotal <= 0) return false;
  const expectedPct = (tokens / rawTotal) * 100;
  const diff = Math.abs(expectedPct - rawPct);
  const tol = Number.isInteger(rawPct)
    ? Math.max(0.6, Math.min(1, rawPct * 0.06))
    : Math.min(1, Math.max(0.1, rawPct * 0.03));
  return diff <= tol;
}

function resolveContextUsage(
  cw: AgyStatusData['context_window'],
): { pct: number; used: number; total: number } {
  const rawTotal = cw.context_window_size > 0 ? cw.context_window_size : 1048576;
  const rawPct = typeof cw.used_percentage === 'number' && Number.isFinite(cw.used_percentage)
    ? cw.used_percentage
    : null;
  const inTokens = Math.max(0, cw.total_input_tokens ?? 0);
  const outTokens = Math.max(0, cw.total_output_tokens ?? 0);
  const cu = cw.current_usage;
  const cuInput = cu && typeof cu === 'object'
    ? Math.max(
        0,
        (cu.input_tokens ?? 0) +
          (cu.cache_creation_input_tokens ?? 0) +
          (cu.cache_read_input_tokens ?? 0),
      )
    : 0;

  if (rawPct == null || rawPct <= 0) {
    if (rawPct === 0 && cuInput === 0 && inTokens === 0) {
      return { pct: 0, used: 0, total: rawTotal };
    }
    const rawUsed = cuInput > 0
      ? cuInput
      : (inTokens > 0 && outTokens > inTokens * 0.5 ? inTokens : inTokens + outTokens);
    const used = Math.min(rawUsed, rawTotal);
    const pct = rawTotal > 0 ? Math.min(100, Math.max(0, Math.round((rawUsed / rawTotal) * 100))) : 0;
    return { pct, used, total: rawTotal };
  }

  const pct = Math.min(100, Math.max(0, Math.round(rawPct)));
  const clampedRawPct = Math.min(100, Math.max(0, rawPct));
  const impliedCeiling = (tokens: number): number => Math.round(tokens / (rawPct / 100));
  const maxImplied = rawTotal * 1.02;

  const isPlausibleActive = (tokens: number): boolean =>
    tokens > 0 && (matchesRawTotal(tokens, rawTotal, rawPct) || impliedCeiling(tokens) <= maxImplied);

  const inValid = isPlausibleActive(inTokens);
  const cuValid = isPlausibleActive(cuInput);

  // Pick the most reliable active context token count:
  // - Antigravity's ContextWindowMetadata puts estimated_tokens_used in total_input_tokens
  //   (updated immediately on compaction/tool outputs), while total_output_tokens is cumulative.
  // - Cumulative modes inflate total_input_tokens well above current_usage's single-turn prompt.
  let activeTokens = 0;
  if (inValid && cuValid) {
    activeTokens = inTokens > cuInput * 1.25 ? cuInput : inTokens;
  } else if (inValid) {
    activeTokens = inTokens;
  } else if (cuValid) {
    activeTokens = cuInput;
  }

  const activeMatchesRaw = activeTokens > 0 && matchesRawTotal(activeTokens, rawTotal, rawPct);

  // Legacy step-sum mode (no current_usage, non-cumulative outTokens, and in + out matches rawTotal).
  if (cuInput === 0 && inTokens > 0 && outTokens > 0 && outTokens <= inTokens * 0.5) {
    const sumTokens = inTokens + outTokens;
    if (sumTokens <= rawTotal && matchesRawTotal(sumTokens, rawTotal, rawPct)) {
      const sumDiff = Math.abs((sumTokens / rawTotal) * 100 - rawPct);
      const activeDiff = activeTokens > 0 ? Math.abs((activeTokens / rawTotal) * 100 - rawPct) : Infinity;
      if (!activeMatchesRaw || sumDiff < activeDiff) {
        return { pct, used: sumTokens, total: rawTotal };
      }
    }
  }

  if (activeMatchesRaw) {
    return { pct, used: Math.min(activeTokens, rawTotal), total: rawTotal };
  }

  if (activeTokens > 0) {
    // Antigravity CLI v1.5.30+ aligns used_percentage with the active auto-compaction ceiling
    // (e.g. 512K for Gemini 4 Neon) while keeping context_window_size at raw model capacity (1M).
    // Derive the effective ceiling so the displayed ratio matches the reported percentage,
    // while preserving genuine overshoot above the compaction ceiling (capped at raw model capacity).
    const imp = impliedCeiling(activeTokens);
    const ceiling = imp >= rawTotal * 0.96 ? rawTotal : Math.max(1, imp);
    return { pct, used: Math.min(activeTokens, rawTotal), total: ceiling };
  }

  // Only used_percentage is reliable/present; derive used token count using clamped percentage.
  const used = Math.min(Math.round((clampedRawPct / 100) * rawTotal), rawTotal);
  return { pct, used, total: rawTotal };
}

export const contextSegment: Segment = {
  id: 'context',
  priority: 10,
  enabled: () => true,
  render(data) {
    const { pct, used, total } = resolveContextUsage(data.context_window);

    const barColor = pctColor(pct);
    const info = `${color(`${pct}%`, barColor, c.bold)}${color(' · ', c.dim)}${color(`${formatTokens(used)}/${formatTokens(total)}`, c.dim)}`;
    const cardWidth = Math.max(16, visibleLength(info));

    const lines = [renderBar(pct, cardWidth), info];
    return { id: 'context', priority: 10, width: cardWidth, lines };
  },
};
