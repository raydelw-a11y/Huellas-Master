/**
 * Single-lane Worker host for CPU-heavy local AVISO analyzers (`audio_v2`, `edge_mirror`).
 * Guarantees at most 1 Worker runs at a time across the process and enforces a hard timeout via `worker.terminate()`.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, type TransferListItem } from 'node:worker_threads';

const DEFAULT_WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'clipAuditWorker.mjs');
const DEFAULT_TIMEOUT_MS = 25_000;

let laneTail: Promise<void> = Promise.resolve();

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = laneTail.then(fn, fn);
  laneTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export interface RunClipAuditWorkerOptions {
  transferList?: TransferListItem[];
  timeoutMs?: number;
  workerPath?: string;
}

export function runClipAuditWorker<T>(
  workerData: Record<string, unknown>,
  opts: RunClipAuditWorkerOptions = {}
): Promise<T | null> {
  const workerPath = opts.workerPath || DEFAULT_WORKER_PATH;
  const timeoutMs = Math.max(50, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const transferList = opts.transferList;

  return runSerialized(
    () =>
      new Promise<T | null>((resolve) => {
        let settled = false;
        let worker: Worker | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finish = (value: T | null) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          resolve(value);
        };

        try {
          worker = new Worker(workerPath, {
            workerData,
            ...(transferList && transferList.length ? { transferList } : {}),
          });
        } catch {
          return finish(null);
        }

        timer = setTimeout(() => {
          try {
            void worker?.terminate().catch(() => {});
          } catch {}
          finish(null);
        }, timeoutMs);

        worker.once('message', (msg: any) => {
          if (msg && msg.ok === true) finish(msg.result as T);
          else finish(null);
        });
        worker.once('error', () => finish(null));
        worker.once('exit', () => finish(null));
      })
  );
}
