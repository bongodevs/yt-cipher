import { parentPort } from "node:worker_threads";
import { potManager } from "./pot.ts";

interface MintRequest {
  id: number;
  visitorData?: string;
  videoId?: string;
  client?: string;
  contentBinding?: string;
  refresh?: boolean;
}

if (!parentPort) {
  throw new Error("potWorker.ts must be executed inside a worker thread");
}

parentPort.on("message", async (request: MintRequest) => {
  const { id, visitorData, videoId, client, contentBinding, refresh } = request;

  try {
    parentPort!.postMessage({
      id,
      type: "success",
      data: await potManager.generatePoToken(
        visitorData,
        videoId,
        client,
        contentBinding,
        refresh,
      ),
    });
  } catch (error) {
    parentPort!.postMessage({
      id,
      type: "error",
      data: { message: error instanceof Error ? error.message : String(error) },
    });
  }
});
