import { readFile } from "node:fs/promises";
import { execInPool } from "./workerPool.ts";
import { loadPlayerFile } from "./playerCache.ts";
import { preprocessedCache } from "./preprocessedCache.ts";
import { solverCache } from "./solverCache.ts";
import { getFromPrepared } from "../ejs/src/yt/solver/solvers.ts";
import type { Solvers } from "./types.ts";
import { sanitizeLabelValue, workerErrors } from "./metrics.ts";
import { stsCache } from "./stsCache.ts";
import { PlayerScript } from "./player.ts";

const preparing = new Map<string, Promise<Solvers | null>>();
type Parser = typeof execInPool;

async function preparePlayer(player: PlayerScript, path: string, cached: boolean, parse: Parser): Promise<string> {
    const raw = await readFile(path, "utf-8");
    try {
        return await parse(raw);
    } catch (error) {
        // Older versions wrote directly to the cache. Retry a damaged disk hit once.
        if (!cached) throw error;
        console.warn(`Player ${player.id} preprocessing failed on a cache hit, refreshing once`);
        const fresh = await loadPlayerFile(player, true);
        stsCache.delete(path);
        const replacement = await readFile(fresh.path, "utf-8");
        if (replacement === raw) throw error;
        return parse(replacement);
    }
}

export async function getSolvers(player: PlayerScript, parse: Parser = execInPool): Promise<Solvers | null> {
    const { path, cached } = await loadPlayerFile(player);
    const existing = solverCache.get(path);
    if (existing) return existing;
    const active = preparing.get(path);
    if (active) return active;
    const pending = buildSolvers(player, path, cached, parse);
    preparing.set(path, pending);
    try {
        return await pending;
    } finally {
        preparing.delete(path);
    }
}

async function buildSolvers(playerScript: PlayerScript, playerCacheKey: string, cached: boolean, parse: Parser) {
    let preprocessedPlayer = preprocessedCache.get(playerCacheKey);
    if (!preprocessedPlayer) {
        try {
            preprocessedPlayer = await preparePlayer(playerScript, playerCacheKey, cached, parse);
        } catch (e) {
            const message = sanitizeLabelValue(e instanceof Error ? e.message : String(e), 120);
            workerErrors.labels({ player_id: playerScript.id, player_type: playerScript.variant, message }).inc();
            throw e;
        }
        preprocessedCache.set(playerCacheKey, preprocessedPlayer);
    }
    
    const solvers = getFromPrepared(preprocessedPlayer);
    if (solvers) {
        solverCache.set(playerCacheKey, solvers);
        return solvers;
    }

    return null;
}
