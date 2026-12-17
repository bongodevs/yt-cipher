import { parentPort } from "node:worker_threads";
import { potManager, TimezoneSyncError } from "./pot.ts";

interface MintRequest {
  id: number;
  visitorData?: string;
  videoId?: string;
  client?: string;
  contentBinding?: string;
}

if (!parentPort) {
  throw new Error("potWorker.ts must be executed inside a worker thread");
}

parentPort.on("message", async (request: MintRequest) => {
  const { id, visitorData, videoId, client, contentBinding } = request;

  try {
    parentPort!.postMessage({
      id,
      type: "success",
      data: await potManager.generatePoToken(
        visitorData,
        videoId,
        client,
        contentBinding,
      ),
    });
  } catch (error) {
    if (error instanceof TimezoneSyncError) {
      parentPort!.postMessage({
        id,
        type: "timezone",
        data: { tz: error.tz },
      });
      return;
    }
    parentPort!.postMessage({
      id,
      type: "error",
      data: { message: error instanceof Error ? error.message : String(error) },
    });
  }
});
