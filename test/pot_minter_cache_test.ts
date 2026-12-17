import assert from "node:assert/strict";
import { test } from "node:test";
import { PoTokenManager } from "../src/pot/pot.ts";

test("minting a token reuses the cached BotGuard minter", async () => {
  const manager = new PoTokenManager();
  const internals = manager as unknown as {
    _minterCache: Map<string, {
      expiry: Date;
      integrityToken: string;
      visitorData: string;
      minter: { mintAsWebsafeString(binding: string): Promise<string> };
    }>;
    generateTokenMinter(): Promise<never>;
  };
  internals._minterCache.set("VD", {
    expiry: new Date(Date.now() + 60_000),
    integrityToken: "integrity",
    visitorData: "VD",
    minter: {
      mintAsWebsafeString: async (binding: string) => `token:${binding}`,
    },
  });
  internals.generateTokenMinter = () => {
    throw new Error("refresh re-ran BotGuard");
  };

  const tokens = await manager.generatePoToken("VD", "video", "WEB");
  assert.equal(tokens.visitorData, "VD");
  assert.equal(tokens.videoIdToken, "token:video");
});
