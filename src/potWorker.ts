import { potManager } from "./pot.ts";

interface MintRequest {
  id: number;
  visitorData?: string;
  videoId?: string;
  client?: string;
  contentBinding?: string;
}

const scope = globalThis as unknown as {
  onmessage: ((e: MessageEvent<MintRequest>) => void) | null;
  postMessage: (message: unknown) => void;
};

scope.onmessage = async (e: MessageEvent<MintRequest>) => {
  const { id, visitorData, videoId, client, contentBinding } = e.data;

  try {
    scope.postMessage({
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
    scope.postMessage({
      id,
      type: "error",
      data: { message: error instanceof Error ? error.message : String(error) },
    });
  }
};
