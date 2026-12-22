/**
 * Who asks for the documentaries whole. Each such read copies all of them (a parse of 13 MB with 25 documentaries,
 * half a second of CPU), and most callers only want one. Counted by the route or the job that asked, since the
 * server started, and shown in /api/status (`docReads`) to find the ones worth turning into a read of one
 * documentary (12/22/2026). A count only: nothing is kept about what was read or for which documentary.
 *
 * What it does NOT count: the two more whole copies every save makes inside the store (the guards' snapshot and the
 * list the save gives back). A route that saves costs three copies and shows one here; the journal says who saves.
 * And a job that re-arms itself with a timer keeps the name of the request that started it.
 */

/**
 * A read nobody names (no request, no job of the server): the functions that asked for it, read from the stack —
 * innermost first, two at most. A function with no name is given its file and line. '' when the stack says nothing.
 */
export function unnamedCallerFromStack(stack: unknown): string {
  const out: string[] = [];
  for (const raw of String(stack || '').slice(0, 4000).split('\n').slice(1)) {
    const line = raw.trim();
    if (!line.startsWith('at ')) continue;
    // this module and readDocumentaries() itself are not who asked
    if (/fullReadCounter\.[cm]?[jt]s|\bFullReadCounter\.|\breadDocumentaries\b/.test(line)) continue;
    // Node's own frames end the search: past them there is no function of the server
    if (/\(?node:/.test(line)) break;
    const m = line.match(/^at (?:async )?(?:new )?(.*?) ?\(?(?:[^()]*[\/\\])?([^\/\\():]+):(\d+):\d+\)?$/);
    if (!m) continue;
    const fn = m[1].replace(/^Object\./, '').replace(/[^\w.$<>]/g, '').slice(0, 40);
    out.push(fn && fn !== '<anonymous>' ? fn : `${m[2].slice(0, 30)}:${m[3]}`);
    if (out.length === 2) break;
  }
  return out.join('<');
}

export class FullReadCounter {
  private total = 0;
  private readonly by = new Map<string, number>();
  private readonly since = Date.now();

  constructor(private readonly maxCallers = 150) {}

  /**
   * A request is named by its method and path, with the documentary's id and any long number taken out (one name
   * per route, not per documentary); a job of the server by its own name; anything else is «servidor:» and the
   * function that asked («servidor» alone when the stack does not say).
   */
  note(ctx: { route?: unknown; method?: unknown; actor?: unknown } | null | undefined): void {
    this.total++;
    // It sits in front of every read of the documentaries: whatever happens here, the read goes on. The name comes
    // from what the request or the job already carries, and the route is cut before it is looked at. A stack is taken
    // only for a read that carries neither (a few a minute), to say which function it was.
    try {
      const path = String(ctx?.route || '')
        .slice(0, 200)
        .replace(/doc-\d{6,}(?:-[a-z0-9]+)*/gi, ':doc')
        .replace(/\d{6,}/g, ':n');
      let who: string;
      if (path) who = `${String(ctx?.method || '').toUpperCase()} ${path}`.trim();
      else if (ctx?.actor) who = String(ctx.actor);
      else {
        const caller = unnamedCallerFromStack(new Error().stack);
        who = caller ? `servidor:${caller}` : 'servidor';
      }
      who = who.slice(0, 120);
      const known = this.by.get(who);
      if (known !== undefined) this.by.set(who, known + 1);
      else if (this.by.size < this.maxCallers) this.by.set(who, 1);
      else this.by.set('(otros)', (this.by.get('(otros)') || 0) + 1);
    } catch {
      // counted in the total, under no name
    }
  }

  /** The total and the callers that read most, most first. */
  status(top = 25): { total: number; sinceMs: number; callers: number; by: Record<string, number> } {
    try {
      const sorted = [...this.by.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
      return { total: this.total, sinceMs: this.since, callers: this.by.size, by: Object.fromEntries(sorted.slice(0, top)) };
    } catch {
      // the status answer must never fail because of this
      return { total: this.total, sinceMs: this.since, callers: 0, by: {} };
    }
  }
}

/** The server's own count. It lives here so that it exists before any code of server.ts can read a documentary. */
export const serverFullReads = new FullReadCounter();
