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

export interface CallerFrame {
  /** the function's name ('' when it has none) */
  fn: string;
  /** the file's base name */
  file: string;
  /** the line as Node has it (of the code as it runs, not of the source) */
  line: number;
}

/**
 * A read nobody names (no request, no job of the server): the functions that asked for it — innermost first, two at
 * most. This module, the looker (server/docLooks.ts) and readDocumentaries() itself are not who asked; Node's own
 * frames end the search. A function with no name is «(anónima)» with its file and line. '' when nothing is left.
 */
export function unnamedCallerFromFrames(frames: ReadonlyArray<CallerFrame>): string {
  const out: string[] = [];
  for (const f of frames || []) {
    const file = String(f?.file || '');
    if (file.startsWith('node:')) break;
    const fn = String(f?.fn || '').replace(/^Object\./, '').replace(/[^\w.$<>]/g, '').slice(0, 40);
    if (/^(fullReadCounter|docLooks)\.[cm]?[jt]s$/.test(file)) continue;
    if (fn === 'readDocumentaries' || fn === 'copies') continue;
    out.push(fn && fn !== '<anonymous>' ? fn : `(anónima)@${file.replace(/[^\w.-]/g, '').slice(0, 30)}~${Number(f?.line) || 0}`);
    if (out.length === 2) break;
  }
  return out.join('<');
}

/**
 * The frames above `below`, as the engine has them. The stack is NOT turned into text: where the server runs (tsx,
 * source maps on) writing a stack with a frame of server.ts makes Node read the whole source map of that file — a
 * pause and memory kept for good. Asking for the frames themselves skips that.
 */
function framesAbove(below: Function): CallerFrame[] {
  const E = Error as any;
  const prev = E.prepareStackTrace;
  try {
    E.prepareStackTrace = (_e: unknown, sites: any[]) => sites;
    const holder: { stack?: any } = {};
    E.captureStackTrace(holder, below);
    const sites = holder.stack;
    if (!Array.isArray(sites)) return [];
    return sites.map((c: any) => {
      // (the function's own name only: a nameless callback of a timer would otherwise be «Timeout._onTimeout», the
      // same for every timer; with no name it is told apart by its file and line)
      const name = String(c.getFunctionName?.() || '');
      let type = '';
      try {
        type = String(c.getTypeName?.() || '');
      } catch {}
      const full = String(c.getFileName?.() || '');
      return {
        fn: name && type && type !== 'Object' && !String(name).includes('.') ? `${type}.${name}` : String(name || ''),
        file: full.startsWith('node:') ? full : full.slice(Math.max(full.lastIndexOf('/'), full.lastIndexOf('\\')) + 1),
        line: Number(c.getLineNumber?.()) || 0,
      };
    });
  } catch {
    return [];
  } finally {
    E.prepareStackTrace = prev;
  }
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
    // only for a read that carries neither (a few a minute), to say which function it was — as frames, never as text.
    try {
      const path = String(ctx?.route || '')
        .slice(0, 200)
        .replace(/doc-\d{6,}(?:-[a-z0-9]+)*/gi, ':doc')
        .replace(/\d{6,}/g, ':n');
      let who: string;
      if (path) who = `${String(ctx?.method || '').toUpperCase()} ${path}`.trim();
      else if (ctx?.actor) who = String(ctx.actor);
      else {
        const caller = unnamedCallerFromFrames(framesAbove(FullReadCounter.prototype.note));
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
