/**
 * Who asks for the documentaries whole. Each such read copies all of them (a parse of 13 MB with 25 documentaries,
 * half a second of CPU), and most callers only want one. Counted by the route or the job that asked, since the
 * server started, and shown in /api/status (`docReads`) to find the ones worth turning into a read of one
 * documentary (12/22/2026). A count only: nothing is kept about what was read or for which documentary.
 */
export class FullReadCounter {
  private total = 0;
  private readonly by = new Map<string, number>();
  private readonly since = Date.now();

  constructor(private readonly maxCallers = 150) {}

  /**
   * A request is named by its method and path, with the documentary's id and any long number taken out (one name
   * per route, not per documentary); a job of the server by its own name; anything else is «servidor».
   */
  note(ctx: { route?: string; method?: string; actor?: string } | null | undefined): void {
    this.total++;
    const path = String(ctx?.route || '')
      .replace(/doc-[a-z0-9-]+/gi, ':doc')
      .replace(/\d{6,}/g, ':n');
    const who = (path ? `${String(ctx?.method || '').toUpperCase()} ${path}`.trim() : String(ctx?.actor || 'servidor')).slice(0, 120);
    const known = this.by.get(who);
    if (known !== undefined) this.by.set(who, known + 1);
    else if (this.by.size < this.maxCallers) this.by.set(who, 1);
    else this.by.set('(otros)', (this.by.get('(otros)') || 0) + 1);
  }

  /** The total and the callers that read most, most first. */
  status(top = 25): { total: number; sinceMs: number; callers: number; by: Record<string, number> } {
    const sorted = [...this.by.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    return { total: this.total, sinceMs: this.since, callers: this.by.size, by: Object.fromEntries(sorted.slice(0, top)) };
  }
}

/** The server's own count. It lives here so that it exists before any code of server.ts can read a documentary. */
export const serverFullReads = new FullReadCounter();
