import process from "node:process";
import { Worker } from "node:worker_threads";
import { potCache, type PotCacheEntry, type PotTokens } from "./potCache.ts";
import { isSessionBound } from "./potBinding.ts";
import { potTokens } from "../metrics.ts";
import type { PoTokenRequest } from "../types.ts";

function num(name: string, fallback: number): number {
  const parsed = parseInt(process.env[name] || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const WORKER_COUNT = num("POT_WORKERS", 1);
const MAX_PENDING = num("POT_MAX_PENDING", 256);
const REQUEST_TIMEOUT = num("POT_REQUEST_TIMEOUT", 30_000);

/** How long a token is advertised as valid, and how long each binding may be reused for. */
const VISITOR_TTL_MS = 6 * 60 * 60 * 1000;
const VIDEO_REUSE_MS = 150_000;
const VISITOR_REUSE_MS = VISITOR_TTL_MS - 5 * 60 * 1000;

export interface PotResult extends PotTokens {
  expiresAt: Date;
}

export class PotError extends Error {
  readonly code: "QUEUE_FULL" | "TIMEOUT" | "GENERATION_FAILED";

  constructor(
    message: string,
    code: "QUEUE_FULL" | "TIMEOUT" | "GENERATION_FAILED",
  ) {
    super(message);
    this.name = "PotError";
    this.code = code;
  }
}

interface PotWorker {
  worker: Worker;
  active?: number;
  /** Set once the worker answered anything; a worker that never did is broken, not crashed. */
  served: boolean;
}

interface PendingTask {
  owner?: PotWorker;
  request: PoTokenRequest;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (tokens: PotTokens) => void;
  reject: (error: Error) => void;
}

const workers: PotWorker[] = [];
const pending = new Map<number, PendingTask>();
const inFlightByKey = new Map<string, Promise<PotCacheEntry>>();
let nextId = 1;
let makeWorker = (env?: Record<string, string | undefined>) =>
  new Worker(
    new URL("./potWorker.ts", import.meta.url),
    env ? { env } : undefined,
  );
let workerTz: string | undefined;

// A worker shares one JS global and manager. An async message handler alone does
// not prevent a second request from mutating that state while the first awaits.
// Keep queued requests in pending so the existing timeout and capacity apply.
function pump() {
  for (const [id, task] of pending) {
    if (task.owner) continue;
    // The timer can still be waiting in the event loop when another job finishes.
    if (performance.now() >= task.deadline) continue;
    const worker = workers.find((w) => w.active === undefined);
    if (!worker) return;
    task.owner = worker;
    worker.active = id;
    try {
      worker.worker.postMessage({ ...task.request, id });
    } catch (error) {
      retire(worker, new PotError(String(error), "GENERATION_FAILED"));
      return;
    }
  }
}

function settle(id: number, settleTask: (task: PendingTask) => void) {
  const task = pending.get(id);
  if (!task) return;

  pending.delete(id);
  clearTimeout(task.timer);
  if (task.owner) task.owner.active = undefined;
  settleTask(task);
  pump();
}

function retire(entry: PotWorker, error: PotError) {
  const index = workers.indexOf(entry);
  if (index < 0) return; // exit following an error or an intentional termination
  workers.splice(index, 1);
  entry.worker.terminate();
  // Avoid a restart loop on module load failure. Timed-out workers can be replaced.
  if (entry.served || error.code === "TIMEOUT") {
    try {
      workers.push(spawn());
    } catch (err) {
      console.error("Could not replace PoToken worker", err);
    }
  }
  if (entry.active !== undefined) {
    settle(entry.active, (task) => task.reject(error));
  }
  if (!workers.length) {
    for (const id of pending.keys()) {
      settle(id, (task) => task.reject(error));
    }
  }
}

function spawn(): PotWorker {
  const env = workerTz ? { ...process.env, TZ: workerTz } : undefined;
  const entry: PotWorker = {
    worker: makeWorker(env),
    served: false,
  };

  entry.worker.on("message", (msg: { id: number; type: string; data: unknown }) => {
    if (msg.type === "timezone") {
      const tz = (msg.data as { tz?: unknown } | undefined)?.tz;
      if (msg.id !== entry.active || typeof tz !== "string" || !tz) return;
      const task = pending.get(msg.id);
      entry.active = undefined;
      if (task?.owner === entry) task.owner = undefined;
      const index = workers.indexOf(entry);
      if (index >= 0) workers.splice(index, 1);
      entry.worker.terminate();
      workerTz = tz;
      process.env.TZ = tz;
      new Date().getTimezoneOffset();
      workers.push(spawn());
      pump();
      return;
    }
    if (msg.id !== entry.active) return;
    entry.served = true;
    const { id, type, data } = msg;
    settle(
      id,
      (task) =>
        type === "success" ? task.resolve(data as PotTokens) : task.reject(
          new PotError(
            (data as { message?: string })?.message || "generation failed",
            "GENERATION_FAILED",
          ),
        ),
    );
  });

  entry.worker.on("error", (error: Error) => {
    console.error("PoToken worker error:", error.message);

    retire(entry, new PotError(error.message || "worker died", "GENERATION_FAILED"));
  });
  entry.worker.on("exit", () => {
    retire(entry, new PotError("worker exited", "GENERATION_FAILED"));
  });

  return entry;
}

export function initializePotWorkers(factory = makeWorker) {
  if (workers.length) return;
  makeWorker = factory;
  for (let i = 0; i < WORKER_COUNT; i++) {
    workers.push(spawn());
  }
  console.log(`Initialized ${WORKER_COUNT} PoToken worker(s)`);
}

function dispatch(req: PoTokenRequest): Promise<PotTokens> {
  if (pending.size >= MAX_PENDING) {
    return Promise.reject(new PotError("service overloaded", "QUEUE_FULL"));
  }

  if (workers.length === 0) {
    return Promise.reject(
      new PotError("no PoToken workers available", "GENERATION_FAILED"),
    );
  }

  const id = nextId++;

  return new Promise<PotTokens>((resolve, reject) => {
    const timer = setTimeout(
      () => {
        // A timeout does not cancel work inside a worker. Retire it before
        // releasing its slot. A still-queued request has no worker to retire.
        const owner = pending.get(id)?.owner;
        const error = new PotError("generation timed out", "TIMEOUT");
        if (owner) retire(owner, error);
        else settle(id, (task) => task.reject(error));
      },
      REQUEST_TIMEOUT,
    );

    pending.set(id, { request: req, deadline: performance.now() + REQUEST_TIMEOUT, timer, resolve, reject });
    pump();
  });
}

/**
 * Cache and dedupe key for one request. A session bound client's videoIdToken binds to visitorData,
 * so its videoId only decides whether one was asked for. An empty visitorData means the worker's
 * own session, which is stable for the worker's lifetime.
 */
export function cacheKey(
  { visitorData, videoId, client, contentBinding }: PoTokenRequest,
) {
  const video = contentBinding
    ? `bound:${contentBinding}`
    : !videoId
    ? "-"
    : isSessionBound(client)
    ? "session"
    : videoId;
  return `${visitorData ?? ""}|${video}`;
}

/** Content bound tokens go stale in minutes; session bound ones last as long as the visitorData. */
export function reuseMs(
  { videoId, client, contentBinding }: PoTokenRequest,
): number {
  const contentBound = contentBinding || (videoId && !isSessionBound(client));
  return contentBound ? VIDEO_REUSE_MS : VISITOR_REUSE_MS;
}

export async function generatePotoken(req: PoTokenRequest): Promise<PotResult> {
  const key = cacheKey(req);

  if (!req.refresh) {
    const cached = potCache.get(key);
    if (cached && Date.now() - cached.mintedAt < reuseMs(req)) {
      return result(req, cached, "reused");
    }

    const existing = inFlightByKey.get(key);
    if (existing) return result(req, await existing, "reused");
  }

  let minting: Promise<PotCacheEntry>;
  minting = dispatch(req)
    .then((tokens) => {
      const entry: PotCacheEntry = { ...tokens, mintedAt: Date.now() };
      potCache.set(key, entry);
      return entry;
    })
    .finally(() => {
      if (inFlightByKey.get(key) === minting) inFlightByKey.delete(key);
    });

  inFlightByKey.set(key, minting);
  return result(req, await minting, "minted");
}

function result(
  req: PoTokenRequest,
  entry: PotCacheEntry,
  outcome: string,
): PotResult {
  potTokens.labels({ binding: "visitor", result: outcome }).inc();
  if (req.videoId || req.contentBinding) {
    potTokens.labels({ binding: "video", result: outcome }).inc();
  }

  return {
    visitorDataToken: entry.visitorDataToken,
    visitorData: entry.visitorData,
    videoIdToken: entry.videoIdToken,
    contentBinding: entry.contentBinding,
    expiresAt: new Date(entry.mintedAt + VISITOR_TTL_MS),
  };
}
