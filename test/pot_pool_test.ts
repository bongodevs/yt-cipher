import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import process from "node:process";
import { test } from "node:test";
import type { Worker } from "node:worker_threads";

test("overlapping requests never share a worker and expired work is discarded", async () => {
  const settings = {
    POT_WORKERS: "4",
    POT_MAX_PENDING: "256",
    POT_REQUEST_TIMEOUT: "500",
  };
  const saved = Object.entries(settings).map(([key]) =>
    [key, process.env[key]] as const
  );
  Object.assign(process.env, settings);
  const { generatePotoken, initializePotWorkers } = await import(
    "../src/pot/potPool.ts"
  );
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const workers: FakeWorker[] = [];
  const workerEnvs: (Record<string, string | undefined> | undefined)[] = [];
  const assigned: string[] = [];
  class FakeWorker extends EventEmitter {
    current?: { id: number; videoId: string };
    terminated = false;
    postMessage(job: { id: number; videoId: string }) {
      assert.equal(this.current, undefined);
      assert.equal(this.terminated, false);
      this.current = job;
      assigned.push(job.videoId);
    }
    complete() {
      const job = this.current!;
      this.current = undefined;
      this.emit("message", {
        id: job.id,
        type: "success",
        data: {
          visitorData: "visitor",
          visitorDataToken: "test",
          videoIdToken: job.videoId,
        },
      });
    }
    terminate() {
      this.terminated = true;
    }
  }
  initializePotWorkers((env) => {
    workerEnvs.push(env);
    const worker = new FakeWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  });
  const request = (videoId: string) =>
    generatePotoken({ client: "WEB", videoId });
  const ids = Array.from({ length: 256 }, (_, i) => String(i));
  const burst = ids.map(request);
  const duplicate = request("3");
  await assert.rejects(request("overflow"), { code: "QUEUE_FULL" });
  assert.deepEqual(assigned, ids.slice(0, 4));
  for (let i = 0; i < 64; i++) {
    for (const worker of workers) worker.complete();
  }
  assert.deepEqual(assigned, ids);
  assert.deepEqual((await Promise.all(burst)).map((v) => v.videoIdToken), ids);
  assert.equal((await duplicate).videoIdToken, "3");
  const slow = Array.from({ length: 4 }, (_, i) => request("slow" + i));
  const outcomes = await Promise.allSettled(slow);
  assert.ok(
    outcomes.every((v) =>
      v.status === "rejected" && v.reason.code === "TIMEOUT"
    ),
  );
  assert.ok(workers.slice(0, 4).every((worker) => worker.terminated));
  assert.equal(workers.length, 8);
  const next = request("next");
  workers[0].emit("exit", 1);
  workers[4].complete();
  assert.equal((await next).videoIdToken, "next");
  const crash = request("crash");
  workers[4].emit("exit", 1);
  await assert.rejects(crash, { code: "GENERATION_FAILED" });

  // A cached token is reused, but a protection refresh must dispatch a new mint.
  const cached = request("cached");
  assert.deepEqual(assigned.slice(-1), ["cached"]);
  workers[5].complete();
  assert.equal((await cached).videoIdToken, "cached");
  assert.equal((await request("cached")).videoIdToken, "cached");
  assert.deepEqual(assigned.slice(-1), ["cached"]);

  const beforeRefresh = assigned.length;
  const refreshed = generatePotoken({
    client: "WEB",
    videoId: "cached",
    refresh: true,
  });
  assert.equal(assigned.length, beforeRefresh + 1);
  assert.deepEqual(assigned.slice(-1), ["cached"]);
  workers[5].complete();
  assert.equal((await refreshed).videoIdToken, "cached");

  // A refresh also does not join a normal mint still in flight for the same key.
  const normal = request("both");
  const parallel = generatePotoken({
    client: "WEB",
    videoId: "both",
    refresh: true,
  });
  assert.deepEqual(assigned.slice(-2), ["both", "both"]);
  workers[5].complete();
  workers[6].complete();
  assert.equal((await normal).videoIdToken, "both");
  assert.equal((await parallel).videoIdToken, "both");

  // A worker that needs a geo timezone is replaced with a TZ-seeded worker and its task retried.
  const savedTz = process.env.TZ;
  const tzTask = request("tz");
  const tzWorker = workers.find((worker) => worker.current?.videoId === "tz")!;
  const tzId = tzWorker.current!.id;
  tzWorker.current = undefined;
  tzWorker.emit("message", {
    id: tzId,
    type: "timezone",
    data: { tz: "Europe/Oslo" },
  });
  assert.equal(tzWorker.terminated, true);
  assert.equal(process.env.TZ, "Europe/Oslo");
  assert.equal(workerEnvs[workerEnvs.length - 1]?.TZ, "Europe/Oslo");
  const retried = workers.find((worker) => worker.current?.videoId === "tz")!;
  assert.notEqual(retried, tzWorker);
  retried.complete();
  assert.equal((await tzTask).videoIdToken, "tz");
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});
