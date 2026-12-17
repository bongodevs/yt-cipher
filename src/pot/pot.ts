import process from "node:process";
import { BG, buildURL, USER_AGENT } from "bgutils-js";
import type {
  BgConfig,
  DescrambledChallenge,
  FetchFunction,
  SnapshotArgs,
  WebPoSignalOutput,
} from "bgutils-js";
import { JSDOM, VirtualConsole } from "jsdom";
import { Innertube } from "youtubei.js";
import type { PotTokens } from "./potCache.ts";
import { isSessionBound } from "./potBinding.ts";

const YT_BASE = "https://www.youtube.com";
const TV_CONFIG_URL =
  "https://www.youtube.com/tv_config?action_get_config=true&client=lb4&theme=cl";
const TV_USER_AGENT =
  "Mozilla/5.0 (Linux arm64-v8a; Android 10) Cobalt/25.lts.30.1034958-gold (unlike Gecko) v8/8.8.278.17-jit gles Starboard/15, Sony_ATV_sdm845_13140765/52.1.C.0.268 (KDDI, SOV38) com.google.android.youtube.tv/5.30.301";
const WEB_CLIENT_NAME = "WEB";
const WEB_CLIENT_VERSION = "2.20260227.01.00";
const GOOG_API_KEY = "AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw";

const CREATE_USE_YT_API = process.env.POT_CREATE_USE_YT_API === "true";
const GENERATEIT_USE_YT_API =
  process.env.POT_GENERATEIT_USE_YT_API !== "false";

/** A BotGuard challenge plus the request key that produced it. The two must match. */
type ChallengeResult = {
  challenge: DescrambledChallenge;
  requestKey: string;
  source: string;
  /** The visitorData the challenge was served for, when the source names one. */
  visitorData?: string;
};

type Minter = Awaited<ReturnType<typeof BG.WebPoMinter.create>>;

type TokenMinter = {
  expiry: Date;
  integrityToken: string;
  minter: Minter;
  /** The visitorData this integrity token is paired with. */
  visitorData: string;
};

/** The four VM entry points BotGuard hands back through its setup callback. */
type VmFunctions = {
  asyncSnapshot: (
    callback: (response: string) => void,
    args: unknown[],
  ) => void;
  shutdown?: (...args: unknown[]) => void;
  passEvent?: (...args: unknown[]) => void;
  checkCamera?: (...args: unknown[]) => void;
};

/** A `bgChallenge` as YouTube inlines it, before it is folded into a `DescrambledChallenge`. */
type RawBgChallenge = {
  messageId?: string;
  program?: string;
  globalName?: string;
  interpreterHash?: string;
  clientExperimentsStateBlob?: string;
  interpreterJavascript?: {
    privateDoNotAccessOrElseSafeScriptWrappedValue?: string | null;
    privateDoNotAccessOrElseTrustedResourceUrlWrappedValue?: string | null;
  };
  interpreterUrl?: {
    privateDoNotAccessOrElseTrustedResourceUrlWrappedValue?: string | null;
  };
};

/**
 * Parse the object literals YouTube inlines in its HTML. Unquoted keys, single-quoted strings,
 * `\xNN` escapes and trailing commas are legal there but not in JSON.
 */
function parseLooseJson(input: string): Record<string, unknown> {
  const normalized = input
    .replace(
      /\\x([0-9a-f]{2})/gi,
      (_, hex) => String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/,\s*([}\]])/g, "$1")
    .replace(
      /'((?:[^'\\]|\\[\s\S])*)'/g,
      (_, s) => JSON.stringify(s.replace(/\\'/g, "'")),
    )
    .replace(/([{,]\s*)([\w$]+)\s*:/g, '$1"$2":');

  const parsed = JSON.parse(normalized);
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string" && /^\s*[{[]/.test(value)) {
      try {
        parsed[key] = JSON.parse(value);
      } catch { /* keep the raw string */ }
    }
  }
  return parsed;
}

/** Fold the several shapes of a `bgChallenge` into one. */
function toDescrambledChallenge(
  bgChallenge: RawBgChallenge | undefined,
): DescrambledChallenge | undefined {
  if (!bgChallenge?.program || !bgChallenge?.globalName) return undefined;
  return {
    messageId: bgChallenge.messageId,
    program: bgChallenge.program,
    globalName: bgChallenge.globalName,
    interpreterHash: bgChallenge.interpreterHash ?? "",
    interpreterJavascript: {
      privateDoNotAccessOrElseSafeScriptWrappedValue:
        bgChallenge.interpreterJavascript
          ?.privateDoNotAccessOrElseSafeScriptWrappedValue ?? null,
      privateDoNotAccessOrElseTrustedResourceUrlWrappedValue:
        bgChallenge.interpreterUrl
          ?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue ??
          bgChallenge.interpreterJavascript
            ?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue ??
          null,
    },
    clientExperimentsStateBlob: bgChallenge.clientExperimentsStateBlob,
  };
}

export class TimezoneSyncError extends Error {
  readonly tz: string;

  constructor(tz: string) {
    super(`Worker timezone must be ${tz}`);
    this.name = "TimezoneSyncError";
    this.tz = tz;
  }
}

function requireGeoTimezone(gl: unknown): void {
  const current = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (current && current !== "UTC" && current !== "Etc/UTC") return;
  if (typeof gl !== "string" || !/^[A-Za-z]{2}$/.test(gl.trim())) return;
  let tz: string | undefined;
  try {
    const locale = new Intl.Locale(`und-${gl.trim().toUpperCase()}`) as unknown as {
      getTimeZones?: () => string[];
    };
    tz = locale.getTimeZones?.()[0];
  } catch {
    return;
  }
  if (tz && tz !== "UTC" && tz !== "Etc/UTC") {
    throw new TimezoneSyncError(tz);
  }
}

export class PoTokenManager {
  private static readonly REQUEST_KEY = "O43z0dpjhgX20SCx4KAo";
  /** How many per-visitor integrity tokens a worker keeps before evicting the oldest. */
  private static readonly MINTER_CACHE_LIMIT = 8;
  private static hasDom = false;
  private _minterCache: Map<string, TokenMinter> = new Map();
  private innertube?: Innertube;

  constructor() {
    if (!PoTokenManager.hasDom) {
      const virtualConsole = new VirtualConsole().forwardTo(console, {
        jsdomErrors: ["unhandled-exception", "resource-loading", "css-parsing"],
      });

      const dom = new JSDOM(
        '<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>',
        {
          url: "https://www.youtube.com/",
          referrer: "https://www.youtube.com/",
          userAgent: USER_AGENT,
          virtualConsole,
        },
      );

      const globals = {
        window: dom.window,
        document: dom.window.document,
        location: dom.window.location,
        origin: dom.window.origin,
        navigator: dom.window.navigator,
      };

      // A worker global has location, origin and navigator as getters, so assigning them throws.
      for (const [key, value] of Object.entries(globals)) {
        Object.defineProperty(globalThis, key, {
          value,
          writable: true,
          configurable: true,
        });
      }
      PoTokenManager.hasDom = true;
    }
  }

  private async getInnertube(): Promise<Innertube> {
    if (!this.innertube) {
      this.innertube = await Innertube.create({ retrieve_player: false });
    }
    return this.innertube;
  }

  private async generateVisitorData(): Promise<string | null> {
    try {
      const innertube = await this.getInnertube();
      const visitorData = innertube.session.context.client.visitorData;
      return visitorData || null;
    } catch (e) {
      console.error("Failed to generate visitor data:", e);
      return null;
    }
  }

  /**
   * The challenge program and the request key sent to `GenerateIT` have to come from the same
   * handshake, so every source returns its own key. A mismatched pair still mints a token, but the
   * streaming backend never attests it and the SABR session parks at `StreamProtectionStatus=2`.
   * Sources are ordered by observed success rate.
   */
  private async getDescrambledChallenge(
    bgConfig: BgConfig,
    visitorData: string,
  ): Promise<ChallengeResult> {
    const attempts: Array<() => Promise<ChallengeResult | undefined>> = [
      () => this.challengeFromHomePage(bgConfig),
      () => this.challengeFromTvConfig(bgConfig),
      () => this.challengeFromWaa(bgConfig),
      () => this.challengeFromAttGet(bgConfig, visitorData),
    ];

    for (const attempt of attempts) {
      try {
        const result = await attempt();
        if (result) {
          console.log(
            `BotGuard challenge acquired from ${result.source} (globalName=${result.challenge.globalName})`,
          );
          return result;
        }
      } catch (e) {
        if (e instanceof TimezoneSyncError) throw e;
        console.warn(
          "BotGuard challenge source failed:",
          e instanceof Error ? e.message : e,
        );
      }
    }

    throw new Error("Could not get Botguard challenge");
  }

  /** The YouTube home page: `ytcfg.set({...})` plus the inline `window.ytAtN({R: ...})`. */
  private async challengeFromHomePage(
    bgConfig: BgConfig,
  ): Promise<ChallengeResult | undefined> {
    const response = await bgConfig.fetch(YT_BASE, {
      headers: {
        "accept": "*/*",
        "accept-language": "en-US,en;q=0.7",
        "user-agent": USER_AGENT,
      },
    });
    if (!response.ok) {
      throw new Error(`youtube.com returned ${response.status}`);
    }
    const html = await response.text();

    // The VM reads experiment flags and the client config out of `yt.config_`. The homepage
    // challenge is bound to this page's VISITOR_DATA, so carry it with the challenge.
    let visitorData: string | undefined;
    const config = html.match(/ytcfg\.set\(({.+?})\);/s)?.[1];
    if (config) {
      const parsed = JSON.parse(config) as Record<string, unknown>;
      const gl =
        (typeof parsed.INNERTUBE_CONTEXT_GL === "string" &&
          parsed.INNERTUBE_CONTEXT_GL) ||
        (typeof parsed.GL === "string" && parsed.GL) ||
        (parsed.INNERTUBE_CONTEXT as { client?: { gl?: unknown } } | undefined)
          ?.client?.gl;
      // BotGuard attests the runtime timezone against the request IP. A UTC container on a
      // non-UTC egress mints tokens the streaming backend refuses (StreamProtectionStatus=2);
      // worker Intl timezone is fixed at startup, so the main thread has to respawn with TZ set.
      requireGeoTimezone(gl);
      const yt = { config_: parsed };
      const global = globalThis as unknown as {
        window: Record<string, unknown>;
        yt?: unknown;
      };
      global.window.yt = yt;
      global.yt = yt;

      const topLevel = parsed.VISITOR_DATA;
      if (typeof topLevel === "string" && topLevel) {
        visitorData = topLevel;
      } else {
        const client = (
          parsed.INNERTUBE_CONTEXT as
            | { client?: { visitorData?: unknown } }
            | undefined
        )?.client;
        if (typeof client?.visitorData === "string" && client.visitorData) {
          visitorData = client.visitorData;
        }
      }
    }

    const attestation = html.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/);
    if (!attestation) return undefined;

    const attested = parseLooseJson(attestation[1]) as {
      R?: { bgChallenge?: RawBgChallenge };
    };
    const challenge = toDescrambledChallenge(attested.R?.bgChallenge);
    if (!challenge) return undefined;
    return {
      challenge,
      requestKey: PoTokenManager.REQUEST_KEY,
      source: "home page",
      visitorData,
    };
  }

  /** The TV config endpoint, which names its own `challengeRequestKey`. */
  private async challengeFromTvConfig(
    bgConfig: BgConfig,
  ): Promise<ChallengeResult | undefined> {
    const response = await bgConfig.fetch(TV_CONFIG_URL, {
      headers: { "accept": "*/*", "user-agent": TV_USER_AGENT },
    });
    if (!response.ok) throw new Error(`tv_config returned ${response.status}`);
    const text = await response.text();
    // The response is JSON behind an anti-hijacking `)]}` guard.
    if (!text.startsWith(")]}")) {
      throw new Error("invalid yt tv_config response");
    }

    const json = JSON.parse(text.slice(4));
    if (!json.challengeParams?.R) return undefined;

    const challenge = toDescrambledChallenge(
      JSON.parse(json.challengeParams.R).bgChallenge,
    );
    if (!challenge) return undefined;
    return {
      challenge,
      requestKey: json.challengeRequestKey || PoTokenManager.REQUEST_KEY,
      source: "tv_config",
    };
  }

  /** The canonical WebPO handshake: `Create` on Google's WAA service. */
  private async challengeFromWaa(
    bgConfig: BgConfig,
  ): Promise<ChallengeResult | undefined> {
    const challenge = await BG.Challenge.create({
      ...bgConfig,
      useYouTubeAPI: CREATE_USE_YT_API,
    });
    if (!challenge?.program || !challenge?.globalName) return undefined;
    return {
      challenge,
      requestKey: bgConfig.requestKey,
      source: CREATE_USE_YT_API ? "youtube Create" : "WAA Create",
    };
  }

  /**
   * Innertube `att/get`. Last resort: it answers the engagement attestation flow, so its program
   * may not match the WebPO request key we send to `GenerateIT`.
   */
  private async challengeFromAttGet(
    bgConfig: BgConfig,
    visitorData: string,
  ): Promise<ChallengeResult | undefined> {
    const context = {
      client: {
        clientName: WEB_CLIENT_NAME,
        clientVersion: WEB_CLIENT_VERSION,
        visitorData,
      },
    };

    const response = await bgConfig.fetch(
      `${YT_BASE}/youtubei/v1/att/get?prettyPrint=false`,
      {
        method: "POST",
        headers: {
          "accept": "*/*",
          "content-type": "application/json",
          "user-agent": USER_AGENT,
          "x-goog-api-key": GOOG_API_KEY,
        },
        body: JSON.stringify({
          context,
          engagementType: "ENGAGEMENT_TYPE_UNBOUND",
        }),
      },
    );
    if (!response.ok) throw new Error(`att/get returned ${response.status}`);

    const attestation = await response.json();
    const challenge = toDescrambledChallenge(attestation?.bgChallenge);
    if (!challenge) return undefined;
    return {
      challenge,
      requestKey: PoTokenManager.REQUEST_KEY,
      source: "att/get",
    };
  }

  /**
   * The VM init function `a` wants nine arguments for the current program. bgutils-js 3.2.0 passes
   * six, which the VM accepts while producing a snapshot the streaming backend refuses to attest,
   * so the call is made here instead.
   */
  private async loadVm(
    challenge: DescrambledChallenge,
    globalObj: BgConfig["globalObj"],
    fetchFn: FetchFunction,
  ): Promise<{ snapshot: (args: SnapshotArgs) => Promise<string> }> {
    const inline = challenge.interpreterJavascript
      ?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    const url = challenge.interpreterJavascript
      ?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;

    const interpreter = inline ||
      (url
        ? await (await fetchFn(url.startsWith("http") ? url : `https:${url}`))
          .text()
        : "");
    if (!interpreter) throw new Error("Could not load VM");

    new Function(interpreter)();

    const vm = globalObj[challenge.globalName];
    if (!vm) throw new Error("BotGuard VM unavailable");
    if (!vm.a) throw new Error("BotGuard VM init function unavailable");

    let resolveVmFunctions!: (value: VmFunctions) => void;
    const vmFunctions = new Promise<VmFunctions>((resolve) => {
      resolveVmFunctions = resolve;
    });

    const vmSetupCallback = (
      asyncSnapshot: VmFunctions["asyncSnapshot"],
      shutdown: VmFunctions["shutdown"],
      passEvent: VmFunctions["passEvent"],
      checkCamera: VmFunctions["checkCamera"],
    ) =>
      resolveVmFunctions({ asyncSnapshot, shutdown, passEvent, checkCamera });

    // Clearcut telemetry hooks. The VM calls them positionally, so all five have to be there.
    const loggerFunctions = [() => {}, () => {}, () => {}, () => {}, () => {}];

    await vm.a(
      challenge.program,
      vmSetupCallback,
      true,
      undefined,
      () => {},
      [[], []],
      undefined,
      false,
      loggerFunctions,
    );

    return {
      snapshot: async (args: SnapshotArgs) => {
        const { asyncSnapshot } = await vmFunctions;
        return await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("VM operation timed out")),
            10_000,
          );
          asyncSnapshot((response: string) => {
            clearTimeout(timer);
            resolve(response);
          }, [
            args.contentBinding,
            args.signedTimestamp,
            args.webPoSignalOutput,
            args.skipPrivacyBuffer,
          ]);
        });
      },
    };
  }

  private async generateTokenMinter(bgConfig: BgConfig): Promise<TokenMinter> {
    // A BotGuard snapshot can occasionally come back without a minter (PMD:Undefined).
    // That snapshot is unusable, so fetch and snapshot a fresh challenge once before failing.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.createTokenMinter(bgConfig);
      } catch (error) {
        const missingMinter = error instanceof Error &&
            error.message.includes("PMD:Undefined");
        if (attempt > 0 || !missingMinter) throw error;
      }
    }
  }

  private async createTokenMinter(bgConfig: BgConfig): Promise<TokenMinter> {
    const { challenge, requestKey, visitorData } =
      await this.getDescrambledChallenge(bgConfig, bgConfig.identifier);

    const vm = await this.loadVm(challenge, bgConfig.globalObj, bgConfig.fetch);

    const webPoSignalOutput: WebPoSignalOutput = [];
    const botguardResponse = await vm.snapshot({ webPoSignalOutput });

    const integrityTokenResp = await bgConfig.fetch(
      buildURL("GenerateIT", GENERATEIT_USE_YT_API),
      {
        method: "POST",
        headers: {
          "content-type": "application/json+protobuf",
          "x-goog-api-key": GOOG_API_KEY,
          "x-user-agent": "grpc-web-javascript/0.1",
          "user-agent": USER_AGENT,
        },
        body: JSON.stringify([requestKey, botguardResponse]),
      },
    );
    if (!integrityTokenResp.ok) {
      throw new Error(`GenerateIT returned ${integrityTokenResp.status}`);
    }

    const [
      integrityToken,
      estimatedTtlSecs,
      mintRefreshThreshold,
      websafeFallbackToken,
    ] = await integrityTokenResp.json();

    const integrityTokenData = {
      integrityToken,
      estimatedTtlSecs,
      mintRefreshThreshold,
      websafeFallbackToken,
    };

    if (!integrityToken) throw new Error("Unexpected empty integrity token");

    // Retire the minter early so an in-flight mint never lands on an expired integrity token.
    const ttlSecs = Number(estimatedTtlSecs);
    const lifetimeSecs = Math.max(
      1,
      (Number.isFinite(ttlSecs) && ttlSecs > 0 ? ttlSecs : 300) - 30,
    );

    const tokenMinter: TokenMinter = {
      expiry: new Date(Date.now() + lifetimeSecs * 1000),
      integrityToken,
      minter: await BG.WebPoMinter.create(
        integrityTokenData,
        webPoSignalOutput,
      ),
      visitorData: visitorData || bgConfig.identifier,
    };

    console.log(
      `BotGuard integrity token minted (ttl=${ttlSecs}s, expires=${tokenMinter.expiry.toISOString()})`,
    );
    return tokenMinter;
  }

  private cacheMinter(key: string, tokenMinter: TokenMinter): void {
    this._minterCache.set(key, tokenMinter);
    while (this._minterCache.size > PoTokenManager.MINTER_CACHE_LIMIT) {
      const oldest = this._minterCache.keys().next().value;
      if (oldest === undefined) break;
      this._minterCache.delete(oldest);
    }
  }

  async generatePoToken(
    visitorData?: string,
    videoId?: string,
    client?: string,
    contentBinding?: string,
  ): Promise<PotTokens> {
    if (!visitorData) {
      visitorData = (await this.generateVisitorData()) || undefined;
      if (!visitorData) throw new Error("Unable to generate visitor data");
    }

    const bgConfig: BgConfig = {
      fetch: (input, init) => fetch(input, init),
      globalObj: globalThis as unknown as BgConfig["globalObj"],
      identifier: visitorData,
      requestKey: PoTokenManager.REQUEST_KEY,
    };

    // Reuse the cached BotGuard minter: a refresh only needs to mint a new token against the
    // integrity token that is already initialized, not run BotGuard again.
    let tokenMinter = this._minterCache.get(visitorData);
    if (!tokenMinter || new Date() >= tokenMinter.expiry) {
      tokenMinter = await this.generateTokenMinter(bgConfig);
      // Key by both the requested input and the visitor the integrity token is actually bound
      // to: the homepage challenge names its own visitor, and the returned token+visitor pair
      // has to agree with the SABR session, or the backend parks it at status 2.
      this.cacheMinter(visitorData, tokenMinter);
      if (tokenMinter.visitorData !== visitorData) {
        this.cacheMinter(tokenMinter.visitorData, tokenMinter);
      }
    }

    const effectiveVisitor = tokenMinter.visitorData;
    const visitorDataToken = await mint(tokenMinter.minter, effectiveVisitor);

    // TVHTML5 binds to a living room nonce that is neither the videoId nor the visitorData, so an
    // explicit binding overrides what the client name would otherwise imply.
    const binding = contentBinding ??
      (!videoId
        ? undefined
        : isSessionBound(client)
        ? effectiveVisitor
        : videoId);

    const videoIdToken = !binding
      ? undefined
      : binding === effectiveVisitor
      ? visitorDataToken
      : await mint(tokenMinter.minter, binding);

    return {
      visitorDataToken,
      visitorData: effectiveVisitor,
      videoIdToken,
      contentBinding: binding,
    };
  }
}

async function mint(minter: Minter, binding: string): Promise<string> {
  const token = await minter.mintAsWebsafeString(binding);
  if (!token) throw new Error("Unexpected empty POT");
  return token;
}

export const potManager = new PoTokenManager();
