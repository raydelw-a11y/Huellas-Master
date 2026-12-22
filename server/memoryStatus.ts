/**
 * The server's memory right now, in MB, for /api/status (`memory`), 12/22/2026. `rss` is what the Mac sees; `heapUsed`
 * and `heapTotal` are JavaScript objects (the copies of the documentaries among them); `external` and `arrayBuffers`
 * are buffers (files read, bodies of requests). It tells which of the two a high `rss` is made of.
 */
export interface MemoryStatusMB {
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
}

export function memoryStatusMB(read: () => Partial<Record<keyof MemoryStatusMB, number>> = () => process.memoryUsage()): MemoryStatusMB | null {
  try {
    const m: Partial<Record<keyof MemoryStatusMB, number>> = read() || {};
    const mb = (n: unknown) => Math.round((Number(n) || 0) / 1048576);
    return { rss: mb(m.rss), heapUsed: mb(m.heapUsed), heapTotal: mb(m.heapTotal), external: mb(m.external), arrayBuffers: mb(m.arrayBuffers) };
  } catch {
    // the status answer must never fail because of this
    return null;
  }
}
