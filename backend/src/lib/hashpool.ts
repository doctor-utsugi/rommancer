/**
 * Pool of worker threads that hash for the scanner, so several files use several CPU cores and the server keeps
 * answering while a library is read. Threads start when needed and stop after a minute idle. If a thread cannot
 * start, the work runs on the main thread as before.
 */
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { hashFile, hashStream, type FileHashes, type HeaderType } from './hash.js';
import { openDiscImage } from './discimage.js';
import { RvzReader } from './rvz.js';
import { extractEntryStream } from './tools.js';
import { env } from '../config/env.js';

export type HashTask =
  | { kind: 'file'; file: string; headerType: HeaderType | string }
  | { kind: 'entry'; file: string; entry: string; headerType: HeaderType | string; size: number; sevenZip: string }
  | { kind: 'disc'; file: string }
  | { kind: 'rvz'; file: string };

const IDLE_MS = 60_000;
/** Threads at most (ROMMANCER_HASH_THREADS); 0 hashes on the main thread */
const MAX_THREADS = (() => {
  const v = process.env.ROMMANCER_HASH_THREADS;
  const cpus = os.availableParallelism?.() ?? os.cpus().length;
  return v !== undefined && v !== '' ? Math.max(0, Math.min(32, Number(v) || 0)) : Math.max(1, Math.min(8, cpus - 1));
})();

interface Slot {
  worker: Worker;
  busy: boolean;
  timer: NodeJS.Timeout | null;
  job: { resolve: (v: FileHashes) => void; reject: (e: Error) => void } | null;
}

const slots: Slot[] = [];
const queue: { task: HashTask; resolve: (v: FileHashes) => void; reject: (e: Error) => void }[] = [];
let nextId = 0;
let broken = false;

function workerUrl() {
  // Under tsx (development) the sources are .ts; the build runs the compiled .js
  return new URL(import.meta.url.endsWith('.ts') ? './hash-worker.ts' : './hash-worker.js', import.meta.url);
}

function drop(slot: Slot) {
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
  if (slot.timer) clearTimeout(slot.timer);
}

function spawnSlot(): Slot | null {
  let worker: Worker;
  try {
    worker = new Worker(workerUrl());
  } catch {
    broken = true;
    return null;
  }
  worker.unref();
  const slot: Slot = { worker, busy: false, timer: null, job: null };
  worker.on('message', (msg: { result?: FileHashes; error?: string }) => {
    const job = slot.job;
    slot.job = null;
    slot.busy = false;
    if (msg.error !== undefined) job?.reject(new Error(msg.error));
    else job?.resolve(msg.result!);
    pump();
  });
  const fail = (e: Error) => {
    drop(slot);
    slot.job?.reject(e);
    slot.job = null;
    pump();
  };
  worker.on('error', fail);
  worker.on('exit', (code) => fail(new Error(`Hash thread stopped (${code})`)));
  slots.push(slot);
  return slot;
}

function pump() {
  while (queue.length) {
    let slot = slots.find((s) => !s.busy);
    if (!slot && slots.length < MAX_THREADS && !broken) slot = spawnSlot() ?? undefined;
    if (!slot) {
      // No thread could start: what is waiting runs on the main thread
      if (broken && !slots.length) for (const q of queue.splice(0)) inline(q.task).then(q.resolve, q.reject);
      return;
    }
    const q = queue.shift()!;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.busy = true;
    slot.job = { resolve: q.resolve, reject: q.reject };
    slot.worker.postMessage({ id: nextId++, task: q.task });
  }
  for (const s of slots) {
    if (s.busy || s.timer) continue;
    s.timer = setTimeout(() => {
      drop(s);
      s.worker.terminate().catch(() => {});
    }, IDLE_MS);
    s.timer.unref();
  }
}

async function inline(t: HashTask): Promise<FileHashes> {
  if (t.kind === 'file') return hashFile(t.file, t.headerType);
  if (t.kind === 'entry') return hashStream(extractEntryStream(t.file, t.entry), t.headerType, t.size);
  const r = t.kind === 'rvz' ? await RvzReader.open(t.file) : await openDiscImage(t.file);
  if (!r) throw new Error(`Not a disc image: ${t.file}`);
  try {
    return await r.hashIso();
  } finally {
    await r.close();
  }
}

function submit(task: HashTask): Promise<FileHashes> {
  if (MAX_THREADS === 0) return inline(task);
  return new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    pump();
  });
}

export const hashPool = {
  file: (file: string, headerType: HeaderType | string = 'none') => submit({ kind: 'file', file, headerType }),
  entry: (file: string, entry: string, headerType: HeaderType | string, size: number) =>
    submit({ kind: 'entry', file, entry, headerType, size, sevenZip: env.bins.sevenZip }),
  /** Hashes of the ISO inside a CSO/ZSO, WBFS or GameCube CISO */
  disc: (file: string) => submit({ kind: 'disc', file }),
  /** Hashes of the ISO inside an RVZ/WIA */
  rvz: (file: string) => submit({ kind: 'rvz', file }),
};
