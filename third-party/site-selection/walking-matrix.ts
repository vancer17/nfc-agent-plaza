/**
 * Adapted from ShaoRoy/site-selection-skill v2.10.79, scripts/walk-matrix.py,
 * walk_tencent_matrix. Apache-2.0. B1 fixes the shop as destination and preserves
 * the caller's origin order. The API duration is retained in seconds.
 */
export async function walkingBatches<T, R>(
  origins: T[],
  query: (origins: T[]) => Promise<R[]>,
  isRateLimit: (error: unknown) => boolean,
  waitForQuota: () => Promise<void>,
): Promise<R[]> {
  const result: R[] = [];
  let size = Math.min(5, origins.length);
  for (let index = 0; index < origins.length;) {
    const chunk = origins.slice(index, index + size);
    try {
      result.push(...await query(chunk));
      index += chunk.length;
    } catch (error) {
      if (!isRateLimit(error) || size <= 1) throw error;
      size = Math.max(1, Math.floor(size / 2));
    }
    if (index < origins.length) await waitForQuota();
  }
  return result;
}
