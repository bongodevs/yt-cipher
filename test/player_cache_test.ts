import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { preprocessPlayer } from "../ejs/src/yt/solver/solvers.ts";
import { PlayerScript } from "../src/player.ts";

test("concurrent player cache misses, atomic refresh and preprocessing recovery", async () => {
    const home = await mkdtemp(join(tmpdir(), "yt-player-test-"));
    const previous = process.env.XDG_CACHE_HOME;
    const originalFetch = globalThis.fetch;
    try {
        process.env.XDG_CACHE_HOME = home;
        const { initializeCache, CACHE_DIR, loadPlayerFile, getPlayerFilePath } = await import("../src/playerCache.ts");
        assert.equal(CACHE_DIR, join(home, "yt-cipher", "player_cache"));
        const { getSolvers } = await import("../src/solver.ts");
        await initializeCache();
        const player = PlayerScript.fromUrl("https://www.youtube.com/s/player/b6fad11a/player_ias.vflset/de_DE/base.js");
        const good = "(function(){}).call(this);";
        let downloads = 0;
        let respond = () => new Response(good);
        globalThis.fetch = (async () => {
            downloads++;
            await new Promise(resolve => setTimeout(resolve, 20));
            return respond();
        }) as typeof fetch;

        const paths = await Promise.all(Array.from({ length: 100 }, () => getPlayerFilePath(player)));
        const path = paths[0]!;
        assert.equal(new Set(paths).size, 1);
        assert.equal(downloads, 1);
        assert.equal(await readFile(path, "utf8"), good);

        for (const bad of [new Response(" "), new Response("<html>error</html>"), new Response("partial", { status: 206 })]) {
            respond = () => bad;
            await assert.rejects(loadPlayerFile(player, true), /Expected|HTTP/);
            assert.equal(await readFile(path, "utf8"), good);
        }

        respond = () => new Response(good);
        await writeFile(path, "");
        await getPlayerFilePath(player);
        assert.equal(await readFile(path, "utf8"), good);
        await writeFile(path, "var broken = 1;");
        downloads = 0;
        let parses = 0;
        const parse = async (raw: string) => {
            parses++;
            return preprocessPlayer(raw);
        };
        const results = await Promise.all(Array.from({ length: 100 }, () => getSolvers(player, parse)));
        assert.ok(results[0]);
        assert.ok(results.every(value => value === results[0]));
        assert.equal(downloads, 1);
        assert.equal(parses, 2);
        assert.equal(await readFile(path, "utf8"), good);

        const other = PlayerScript.fromUrl("https://www.youtube.com/s/player/aaaa2222/player_ias.vflset/en_US/base.js");
        respond = () => new Response("var unsupported = 1;");
        await getPlayerFilePath(other);
        downloads = 0;
        await assert.rejects(getSolvers(other, parse), /unexpected structure/);
        assert.equal(downloads, 1);
        respond = () => new Response(good);
        assert.ok(await getSolvers(other, parse));
        assert.equal((await readdir(CACHE_DIR)).length, 2);
    } finally {
        globalThis.fetch = originalFetch;
        if (previous === undefined) delete process.env.XDG_CACHE_HOME;
        else process.env.XDG_CACHE_HOME = previous;
        await rm(home, { recursive: true, force: true });
    }
});
