// server/vercel-entry.ts
import "dotenv/config";
import express from "express";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { createExpressMiddleware } from "@trpc/server/adapters/express";

// shared/const.ts
var COOKIE_NAME = "app_session_id";
var ONE_YEAR_MS = 1e3 * 60 * 60 * 24 * 365;
var AXIOS_TIMEOUT_MS = 3e4;
var UNAUTHED_ERR_MSG = "Please login (10001)";
var DASHBOARD_LOCKED_MSG = "Dashboard locked (10003)";
var NOT_ADMIN_ERR_MSG = "You do not have required permission (10002)";

// server/db.ts
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";

// drizzle/schema.ts
import { int, mysqlEnum, mysqlTable, text, timestamp, varchar } from "drizzle-orm/mysql-core";
var users = mysqlTable("users", {
  /**
   * Surrogate primary key. Auto-incremented numeric value managed by the database.
   * Use this for relations between tables.
   */
  id: int("id").autoincrement().primaryKey(),
  /** Manus OAuth identifier (openId) returned from the OAuth callback. Unique per user. */
  openId: varchar("openId", { length: 64 }).notNull().unique(),
  name: text("name"),
  email: varchar("email", { length: 320 }),
  loginMethod: varchar("loginMethod", { length: 64 }),
  role: mysqlEnum("role", ["user", "admin"]).default("user").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  lastSignedIn: timestamp("lastSignedIn").defaultNow().notNull()
});
var interestSnapshots = mysqlTable("interestSnapshots", {
  id: int("id").autoincrement().primaryKey(),
  /** 快照日期 (UTC) */
  snapshotDate: timestamp("snapshotDate").notNull(),
  /** 帳戶名稱 (e.g., Account 1, Account 2) */
  accountName: varchar("accountName", { length: 64 }).notNull(),
  /** 該帳戶該日期的利息總額 (USD) */
  interestUsd: text("interestUsd").notNull(),
  /** 該帳戶該日期的利息筆數 */
  interestCount: int("interestCount").notNull(),
  /** 該帳戶該日期的 funding 錢包本金 (USD)，用於計算年化報酬率 */
  principalUsd: text("principalUsd"),
  /** 記錄建立時間 */
  createdAt: timestamp("createdAt").defaultNow().notNull()
});

// server/_core/env.ts
var ENV = {
  appId: process.env.VITE_APP_ID ?? "",
  cookieSecret: process.env.JWT_SECRET ?? "",
  databaseUrl: process.env.DATABASE_URL ?? "",
  oAuthServerUrl: process.env.OAUTH_SERVER_URL ?? "",
  ownerOpenId: process.env.OWNER_OPEN_ID ?? "",
  isProduction: process.env.NODE_ENV === "production",
  forgeApiUrl: process.env.BUILT_IN_FORGE_API_URL ?? "",
  forgeApiKey: process.env.BUILT_IN_FORGE_API_KEY ?? ""
};

// server/db.ts
import { gte, lt, desc, and } from "drizzle-orm";
var _db = null;
async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      _db = drizzle(process.env.DATABASE_URL);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}
async function upsertUser(user) {
  if (!user.openId) {
    throw new Error("User openId is required for upsert");
  }
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot upsert user: database not available");
    return;
  }
  try {
    const values = {
      openId: user.openId
    };
    const updateSet = {};
    const textFields = ["name", "email", "loginMethod"];
    const assignNullable = (field) => {
      const value = user[field];
      if (value === void 0) return;
      const normalized = value ?? null;
      values[field] = normalized;
      updateSet[field] = normalized;
    };
    textFields.forEach(assignNullable);
    if (user.lastSignedIn !== void 0) {
      values.lastSignedIn = user.lastSignedIn;
      updateSet.lastSignedIn = user.lastSignedIn;
    }
    if (user.role !== void 0) {
      values.role = user.role;
      updateSet.role = user.role;
    } else if (user.openId === ENV.ownerOpenId) {
      values.role = "admin";
      updateSet.role = "admin";
    }
    if (!values.lastSignedIn) {
      values.lastSignedIn = /* @__PURE__ */ new Date();
    }
    if (Object.keys(updateSet).length === 0) {
      updateSet.lastSignedIn = /* @__PURE__ */ new Date();
    }
    await db.insert(users).values(values).onDuplicateKeyUpdate({
      set: updateSet
    });
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}
async function getUserByOpenId(openId) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get user: database not available");
    return void 0;
  }
  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);
  return result.length > 0 ? result[0] : void 0;
}
async function queryInterestSnapshots(days = 365) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot query interest snapshots: database not available");
    return [];
  }
  const startDate = /* @__PURE__ */ new Date();
  startDate.setDate(startDate.getDate() - days);
  try {
    return await db.select().from(interestSnapshots).where(gte(interestSnapshots.snapshotDate, startDate)).orderBy(desc(interestSnapshots.snapshotDate));
  } catch (error) {
    console.error("[Database] Failed to query interest snapshots:", error);
    return [];
  }
}
async function queryInterestSnapshotsByAccount(accountName, days = 365) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot query interest snapshots: database not available");
    return [];
  }
  const startDate = /* @__PURE__ */ new Date();
  startDate.setDate(startDate.getDate() - days);
  try {
    return await db.select().from(interestSnapshots).where(
      and(
        gte(interestSnapshots.snapshotDate, startDate),
        eq(interestSnapshots.accountName, accountName)
      )
    ).orderBy(desc(interestSnapshots.snapshotDate));
  } catch (error) {
    console.error("[Database] Failed to query interest snapshots by account:", error);
    return [];
  }
}
async function insertInterestSnapshot(snapshotDate, accountName, interestUsd, interestCount, principalUsd) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot insert interest snapshot: database not available");
    return;
  }
  const startOfDay = new Date(
    Date.UTC(snapshotDate.getUTCFullYear(), snapshotDate.getUTCMonth(), snapshotDate.getUTCDate())
  );
  const endOfDay = new Date(startOfDay.getTime() + 24 * 60 * 60 * 1e3);
  try {
    const existing = await db.select({ id: interestSnapshots.id }).from(interestSnapshots).where(
      and(
        eq(interestSnapshots.accountName, accountName),
        gte(interestSnapshots.snapshotDate, startOfDay),
        lt(interestSnapshots.snapshotDate, endOfDay)
      )
    ).limit(1);
    if (existing.length > 0) {
      await db.update(interestSnapshots).set({ snapshotDate, interestUsd, interestCount, principalUsd }).where(eq(interestSnapshots.id, existing[0].id));
    } else {
      await db.insert(interestSnapshots).values({
        snapshotDate,
        accountName,
        interestUsd,
        interestCount,
        principalUsd
      });
    }
  } catch (error) {
    console.error("[Database] Failed to insert interest snapshot:", error);
  }
}

// server/_core/cookies.ts
function isSecureRequest(req) {
  if (req.protocol === "https") return true;
  const forwardedProto = req.headers["x-forwarded-proto"];
  if (!forwardedProto) return false;
  const protoList = Array.isArray(forwardedProto) ? forwardedProto : forwardedProto.split(",");
  return protoList.some((proto) => proto.trim().toLowerCase() === "https");
}
function getSessionCookieOptions(req) {
  return {
    httpOnly: true,
    path: "/",
    sameSite: "none",
    secure: isSecureRequest(req)
  };
}

// shared/_core/errors.ts
var HttpError = class extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
    this.name = "HttpError";
  }
};
var ForbiddenError = (msg) => new HttpError(403, msg);

// server/_core/sdk.ts
import axios from "axios";
import { parse as parseCookieHeader } from "cookie";
import { SignJWT, jwtVerify } from "jose";
var isNonEmptyString = (value) => typeof value === "string" && value.length > 0;
var EXCHANGE_TOKEN_PATH = `/webdev.v1.WebDevAuthPublicService/ExchangeToken`;
var GET_USER_INFO_PATH = `/webdev.v1.WebDevAuthPublicService/GetUserInfo`;
var GET_USER_INFO_WITH_JWT_PATH = `/webdev.v1.WebDevAuthPublicService/GetUserInfoWithJwt`;
var OAuthService = class {
  constructor(client) {
    this.client = client;
    if (ENV.oAuthServerUrl) {
      console.log("[OAuth] Initialized with baseURL:", ENV.oAuthServerUrl);
    } else {
      console.warn(
        "[OAuth] OAUTH_SERVER_URL is not configured. OAuth login will not work."
      );
    }
  }
  decodeState(state) {
    const redirectUri = atob(state);
    return redirectUri;
  }
  async getTokenByCode(code, state) {
    const payload = {
      clientId: ENV.appId,
      grantType: "authorization_code",
      code,
      redirectUri: this.decodeState(state)
    };
    const { data } = await this.client.post(
      EXCHANGE_TOKEN_PATH,
      payload
    );
    return data;
  }
  async getUserInfoByToken(token) {
    const { data } = await this.client.post(
      GET_USER_INFO_PATH,
      {
        accessToken: token.accessToken
      }
    );
    return data;
  }
};
var createOAuthHttpClient = () => axios.create({
  baseURL: ENV.oAuthServerUrl,
  timeout: AXIOS_TIMEOUT_MS
});
var SDKServer = class {
  client;
  oauthService;
  constructor(client = createOAuthHttpClient()) {
    this.client = client;
    this.oauthService = new OAuthService(this.client);
  }
  deriveLoginMethod(platforms, fallback) {
    if (fallback && fallback.length > 0) return fallback;
    if (!Array.isArray(platforms) || platforms.length === 0) return null;
    const set = new Set(
      platforms.filter((p) => typeof p === "string")
    );
    if (set.has("REGISTERED_PLATFORM_EMAIL")) return "email";
    if (set.has("REGISTERED_PLATFORM_GOOGLE")) return "google";
    if (set.has("REGISTERED_PLATFORM_APPLE")) return "apple";
    if (set.has("REGISTERED_PLATFORM_MICROSOFT") || set.has("REGISTERED_PLATFORM_AZURE"))
      return "microsoft";
    if (set.has("REGISTERED_PLATFORM_GITHUB")) return "github";
    const first = Array.from(set)[0];
    return first ? first.toLowerCase() : null;
  }
  /**
   * Exchange OAuth authorization code for access token
   * @example
   * const tokenResponse = await sdk.exchangeCodeForToken(code, state);
   */
  async exchangeCodeForToken(code, state) {
    return this.oauthService.getTokenByCode(code, state);
  }
  /**
   * Get user information using access token
   * @example
   * const userInfo = await sdk.getUserInfo(tokenResponse.accessToken);
   */
  async getUserInfo(accessToken) {
    const data = await this.oauthService.getUserInfoByToken({
      accessToken
    });
    const loginMethod = this.deriveLoginMethod(
      data?.platforms,
      data?.platform ?? data.platform ?? null
    );
    return {
      ...data,
      platform: loginMethod,
      loginMethod
    };
  }
  parseCookies(cookieHeader) {
    if (!cookieHeader) {
      return /* @__PURE__ */ new Map();
    }
    const parsed = parseCookieHeader(cookieHeader);
    return new Map(Object.entries(parsed));
  }
  getSessionSecret() {
    const secret = ENV.cookieSecret;
    return new TextEncoder().encode(secret);
  }
  /**
   * Create a session token for a Manus user openId
   * @example
   * const sessionToken = await sdk.createSessionToken(userInfo.openId);
   */
  async createSessionToken(openId, options = {}) {
    return this.signSession(
      {
        openId,
        appId: ENV.appId,
        name: options.name || ""
      },
      options
    );
  }
  async signSession(payload, options = {}) {
    const issuedAt = Date.now();
    const expiresInMs = options.expiresInMs ?? ONE_YEAR_MS;
    const expirationSeconds = Math.floor((issuedAt + expiresInMs) / 1e3);
    const secretKey = this.getSessionSecret();
    return new SignJWT({
      openId: payload.openId,
      appId: payload.appId,
      name: payload.name
    }).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setExpirationTime(expirationSeconds).sign(secretKey);
  }
  async verifySession(cookieValue) {
    if (!cookieValue) {
      console.warn("[Auth] Missing session cookie");
      return null;
    }
    try {
      const secretKey = this.getSessionSecret();
      const { payload } = await jwtVerify(cookieValue, secretKey, {
        algorithms: ["HS256"]
      });
      const { openId, appId, name } = payload;
      if (!isNonEmptyString(openId) || !isNonEmptyString(appId) || !isNonEmptyString(name)) {
        console.warn("[Auth] Session payload missing required fields");
        return null;
      }
      return {
        openId,
        appId,
        name
      };
    } catch (error) {
      console.warn("[Auth] Session verification failed", String(error));
      return null;
    }
  }
  async getUserInfoWithJwt(jwtToken) {
    const payload = {
      jwtToken,
      projectId: ENV.appId
    };
    const { data } = await this.client.post(
      GET_USER_INFO_WITH_JWT_PATH,
      payload
    );
    const loginMethod = this.deriveLoginMethod(
      data?.platforms,
      data?.platform ?? data.platform ?? null
    );
    return {
      ...data,
      platform: loginMethod,
      loginMethod
    };
  }
  async authenticateRequest(req) {
    const cookies = this.parseCookies(req.headers.cookie);
    const sessionCookie = cookies.get(COOKIE_NAME);
    const session = await this.verifySession(sessionCookie);
    if (!session) {
      throw ForbiddenError("Invalid session cookie");
    }
    const sessionUserId = session.openId;
    const signedInAt = /* @__PURE__ */ new Date();
    let user = await getUserByOpenId(sessionUserId);
    if (!user) {
      try {
        const userInfo = await this.getUserInfoWithJwt(sessionCookie ?? "");
        await upsertUser({
          openId: userInfo.openId,
          name: userInfo.name || null,
          email: userInfo.email ?? null,
          loginMethod: userInfo.loginMethod ?? userInfo.platform ?? null,
          lastSignedIn: signedInAt
        });
        user = await getUserByOpenId(userInfo.openId);
      } catch (error) {
        console.error("[Auth] Failed to sync user from OAuth:", error);
        throw ForbiddenError("Failed to sync user info");
      }
    }
    if (!user) {
      throw ForbiddenError("User not found");
    }
    await upsertUser({
      openId: user.openId,
      lastSignedIn: signedInAt
    });
    return user;
  }
};
var sdk = new SDKServer();

// server/_core/oauth.ts
function getQueryParam(req, key) {
  const value = req.query[key];
  return typeof value === "string" ? value : void 0;
}
function registerOAuthRoutes(app2) {
  app2.get("/api/oauth/callback", async (req, res) => {
    const code = getQueryParam(req, "code");
    const state = getQueryParam(req, "state");
    if (!code || !state) {
      res.status(400).json({ error: "code and state are required" });
      return;
    }
    try {
      const tokenResponse = await sdk.exchangeCodeForToken(code, state);
      const userInfo = await sdk.getUserInfo(tokenResponse.accessToken);
      if (!userInfo.openId) {
        res.status(400).json({ error: "openId missing from user info" });
        return;
      }
      await upsertUser({
        openId: userInfo.openId,
        name: userInfo.name || null,
        email: userInfo.email ?? null,
        loginMethod: userInfo.loginMethod ?? userInfo.platform ?? null,
        lastSignedIn: /* @__PURE__ */ new Date()
      });
      const sessionToken = await sdk.createSessionToken(userInfo.openId, {
        name: userInfo.name || "",
        expiresInMs: ONE_YEAR_MS
      });
      const cookieOptions2 = getSessionCookieOptions(req);
      res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions2, maxAge: ONE_YEAR_MS });
      res.redirect(302, "/");
    } catch (error) {
      console.error("[OAuth] Callback failed", error);
      res.status(500).json({ error: "OAuth callback failed" });
    }
  });
}

// server/_core/systemRouter.ts
import { z } from "zod";

// server/_core/notification.ts
import { TRPCError } from "@trpc/server";
var TITLE_MAX_LENGTH = 1200;
var CONTENT_MAX_LENGTH = 2e4;
var trimValue = (value) => value.trim();
var isNonEmptyString2 = (value) => typeof value === "string" && value.trim().length > 0;
var buildEndpointUrl = (baseUrl) => {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(
    "webdevtoken.v1.WebDevService/SendNotification",
    normalizedBase
  ).toString();
};
var validatePayload = (input) => {
  if (!isNonEmptyString2(input.title)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Notification title is required."
    });
  }
  if (!isNonEmptyString2(input.content)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Notification content is required."
    });
  }
  const title = trimValue(input.title);
  const content = trimValue(input.content);
  if (title.length > TITLE_MAX_LENGTH) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Notification title must be at most ${TITLE_MAX_LENGTH} characters.`
    });
  }
  if (content.length > CONTENT_MAX_LENGTH) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Notification content must be at most ${CONTENT_MAX_LENGTH} characters.`
    });
  }
  return { title, content };
};
async function notifyOwner(payload) {
  const { title, content } = validatePayload(payload);
  if (!ENV.forgeApiUrl) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Notification service URL is not configured."
    });
  }
  if (!ENV.forgeApiKey) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Notification service API key is not configured."
    });
  }
  const endpoint = buildEndpointUrl(ENV.forgeApiUrl);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${ENV.forgeApiKey}`,
        "content-type": "application/json",
        "connect-protocol-version": "1"
      },
      body: JSON.stringify({ title, content })
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.warn(
        `[Notification] Failed to notify owner (${response.status} ${response.statusText})${detail ? `: ${detail}` : ""}`
      );
      return false;
    }
    return true;
  } catch (error) {
    console.warn("[Notification] Error calling notification service:", error);
    return false;
  }
}

// server/_core/trpc.ts
import { initTRPC, TRPCError as TRPCError2 } from "@trpc/server";
import superjson from "superjson";
var t = initTRPC.context().create({
  transformer: superjson
});
var router = t.router;
var publicProcedure = t.procedure;
var requireUser = t.middleware(async (opts) => {
  const { ctx, next } = opts;
  if (!ctx.user) {
    throw new TRPCError2({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }
  return next({
    ctx: {
      ...ctx,
      user: ctx.user
    }
  });
});
var protectedProcedure = t.procedure.use(requireUser);
var adminProcedure = t.procedure.use(
  t.middleware(async (opts) => {
    const { ctx, next } = opts;
    if (!ctx.user || ctx.user.role !== "admin") {
      throw new TRPCError2({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    }
    return next({
      ctx: {
        ...ctx,
        user: ctx.user
      }
    });
  })
);

// server/_core/systemRouter.ts
var systemRouter = router({
  health: publicProcedure.input(
    z.object({
      timestamp: z.number().min(0, "timestamp cannot be negative")
    })
  ).query(() => ({
    ok: true
  })),
  notifyOwner: adminProcedure.input(
    z.object({
      title: z.string().min(1, "title is required"),
      content: z.string().min(1, "content is required")
    })
  ).mutation(async ({ input }) => {
    const delivered = await notifyOwner(input);
    return {
      success: delivered
    };
  })
});

// server/lib/bitfinex.ts
import crypto from "crypto";
var lastNonce = 0;
function nextNonce() {
  let nonce = Date.now() * 1e3;
  if (nonce <= lastNonce) {
    nonce = lastNonce + 1;
  }
  lastNonce = nonce;
  return nonce.toString();
}
async function fetchDailyInterest(apiKey, apiSecret, accountName, retries = 3) {
  const now = Date.now();
  const start = now - 24 * 60 * 60 * 1e3;
  const apiPath = "v2/auth/r/ledgers/hist";
  const bodyStr = JSON.stringify({ category: 28, limit: 2500, start, end: now });
  for (let attempt = 1; attempt <= retries; attempt++) {
    const nonce = nextNonce();
    const signaturePayload = `/api/${apiPath}${nonce}${bodyStr}`;
    const signature = crypto.createHmac("sha384", apiSecret).update(signaturePayload).digest("hex");
    const headers = {
      "bfx-nonce": nonce,
      "bfx-apikey": apiKey,
      "bfx-signature": signature,
      "Content-Type": "application/json"
    };
    try {
      const res = await fetch(`https://api.bitfinex.com/${apiPath}`, {
        method: "POST",
        headers,
        body: bodyStr
      });
      const data = await res.json();
      if (!Array.isArray(data)) {
        throw new Error(`Unexpected response: ${JSON.stringify(data)}`);
      }
      if (data[0] === "error") {
        const errMsg = `API Error: ${data[2]}`;
        if (attempt < retries) {
          await sleep(Math.pow(2, attempt) * 1e3);
          continue;
        }
        return { accountName, totalInterest: 0, currency: "USD", entries: 0, error: errMsg };
      }
      let totalInterest = 0;
      let entries = 0;
      for (const entry of data) {
        if (Array.isArray(entry) && entry.length > 5) {
          const amount = entry[5];
          if (typeof amount === "number" && amount > 0) {
            totalInterest += amount;
            entries++;
          }
        }
      }
      return { accountName, totalInterest, currency: "USD", entries };
    } catch (err) {
      if (attempt < retries) {
        await sleep(Math.pow(2, attempt) * 1e3);
      } else {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return { accountName, totalInterest: 0, currency: "USD", entries: 0, error: errorMsg };
      }
    }
  }
  return { accountName, totalInterest: 0, currency: "USD", entries: 0, error: "Max retries exceeded" };
}
async function fetchFundingBalance(apiKey, apiSecret, retries = 3) {
  const apiPath = "v2/auth/r/wallets";
  const bodyStr = "{}";
  for (let attempt = 1; attempt <= retries; attempt++) {
    const nonce = nextNonce();
    const signaturePayload = `/api/${apiPath}${nonce}${bodyStr}`;
    const signature = crypto.createHmac("sha384", apiSecret).update(signaturePayload).digest("hex");
    const headers = {
      "bfx-nonce": nonce,
      "bfx-apikey": apiKey,
      "bfx-signature": signature,
      "Content-Type": "application/json"
    };
    try {
      const res = await fetch(`https://api.bitfinex.com/${apiPath}`, {
        method: "POST",
        headers,
        body: bodyStr
      });
      const data = await res.json();
      if (!Array.isArray(data)) {
        throw new Error(`Unexpected response: ${JSON.stringify(data)}`);
      }
      if (data[0] === "error") {
        if (attempt < retries) {
          await sleep(Math.pow(2, attempt) * 1e3);
          continue;
        }
        return 0;
      }
      let principal = 0;
      for (const wallet of data) {
        if (Array.isArray(wallet) && wallet[0] === "funding" && typeof wallet[2] === "number") {
          principal += wallet[2];
        }
      }
      return principal;
    } catch {
      if (attempt < retries) {
        await sleep(Math.pow(2, attempt) * 1e3);
      } else {
        return 0;
      }
    }
  }
  return 0;
}
async function fetchAllAccountsInterest(accounts) {
  return Promise.all(
    accounts.map(async (acc) => {
      const interest = await fetchDailyInterest(acc.key, acc.secret, acc.name);
      const principal = await fetchFundingBalance(acc.key, acc.secret);
      return { ...interest, principal };
    })
  );
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// server/lib/funding.ts
var PUBLIC_API = "https://api-pub.bitfinex.com";
async function fetchFrrHistory(symbol) {
  const res = await fetch(
    `${PUBLIC_API}/v2/funding/stats/${encodeURIComponent(symbol)}/hist?limit=250`
  );
  const data = await res.json();
  if (!Array.isArray(data) || data[0] === "error") {
    throw new Error(`\u7121\u6CD5\u53D6\u5F97 ${symbol} FRR \u6B77\u53F2: ${JSON.stringify(data).slice(0, 200)}`);
  }
  const points = [];
  for (const row of data) {
    if (!Array.isArray(row)) continue;
    const [mts, , , frr] = row;
    if (typeof mts === "number" && typeof frr === "number" && frr > 0) {
      points.push({ mts, frr: frr * 365 });
    }
  }
  return points;
}

// server/lib/funding-efficiency.ts
var FUNDING_FEE_RATE = 0.15;
var LOW_CAPTURE_THRESHOLD = 0.85;
var MIN_DAYS_FOR_ALERT = 3;
var MIN_PRINCIPAL = 150;
var DAY_MS = 24 * 60 * 60 * 1e3;
var PAYOUT_OFFSET_MS = 90 * 60 * 1e3;
function utcDay(date) {
  return new Date(date).toISOString().slice(0, 10);
}
function frrByPayoutDay(points) {
  const sums = /* @__PURE__ */ new Map();
  for (const { mts, frr } of points) {
    const day = utcDay(mts - PAYOUT_OFFSET_MS + DAY_MS);
    const acc = sums.get(day) ?? { sum: 0, n: 0 };
    acc.sum += frr;
    acc.n += 1;
    sums.set(day, acc);
  }
  return new Map(Array.from(sums, ([day, { sum, n }]) => [day, sum / n]));
}
function computeEfficiency(income, frrByDay) {
  const usable = income.filter((d) => d.principal > 0 && (frrByDay.get(d.day) ?? 0) > 0).sort((a, b) => a.day.localeCompare(b.day));
  if (usable.length === 0) return null;
  let interest = 0;
  let expected = 0;
  let principal = 0;
  for (const d of usable) {
    interest += d.interest;
    expected += d.principal * frrByDay.get(d.day) * (1 - FUNDING_FEE_RATE);
    principal += d.principal;
  }
  const days = usable.length;
  const latest = usable[days - 1];
  const capture = interest / expected;
  return {
    days,
    netApy: interest / principal * 365 * 100,
    frrNetApy: expected / principal * 365 * 100,
    capture,
    idleEquivalent: Math.max(0, 1 - capture) * latest.principal,
    dailyShortfall: Math.max(0, expected - interest) / days,
    alert: latest.principal >= MIN_PRINCIPAL && // 整天零利息在正常出借時不會發生，不必等滿天數
    (latest.interest === 0 || days >= MIN_DAYS_FOR_ALERT && capture < LOW_CAPTURE_THRESHOLD)
  };
}

// server/lib/telegram.ts
function escapeHtml(text2) {
  return text2.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function formatInterestReport(results, executedAt, efficiency = {}) {
  const dateStr = executedAt.toLocaleString("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
  const totalInterest = results.reduce((sum, r) => sum + r.totalInterest, 0);
  const successCount = results.filter((r) => !r.error).length;
  let message = `\u{1F4CA} <b>Bitfinex \u6BCF\u65E5\u5229\u606F\u5831\u544A</b>
`;
  message += `\u{1F5D3} <i>${dateStr} (\u53F0\u7063\u6642\u9593)</i>

`;
  for (const result of results) {
    if (result.error) {
      message += `<b>${escapeHtml(result.accountName)}:</b>
`;
      message += `\u274C \u67E5\u8A62\u5931\u6557: ${escapeHtml(result.error)}

`;
    } else {
      message += `<b>${escapeHtml(result.accountName)}:</b>
`;
      message += `\u{1F4B0} ${result.totalInterest.toFixed(8)} ${result.currency}`;
      message += result.entries > 0 ? ` (${result.entries} \u7B46)
` : `
`;
      message += formatEfficiency(efficiency[result.accountName]);
      message += `
`;
    }
  }
  message += `\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501
`;
  message += `\u{1F4C8} <b>\u4ECA\u65E5\u7E3D\u5229\u606F:</b>
`;
  message += `\u{1F3AF} <b>${totalInterest.toFixed(8)} USD</b>
`;
  message += `<i>\u6210\u529F\u67E5\u8A62 ${successCount}/${results.length} \u500B\u5E33\u6236</i>`;
  return message;
}
function formatEfficiency(e) {
  if (!e) return "";
  let text2 = `\u{1F4D0} \u8FD1 ${e.days} \u65E5\u5E74\u5316 ${e.netApy.toFixed(2)}%\uFF08FRR \u6DE8\u503C ${e.frrNetApy.toFixed(2)}%\uFF0C\u5BE6\u6536\u7387 ${(e.capture * 100).toFixed(0)}%\uFF09
`;
  if (e.alert) {
    text2 += `\u26A0\uFE0F <b>\u6536\u76CA\u504F\u4F4E</b>\uFF1A\u7D04\u7B49\u65BC ${e.idleEquivalent.toFixed(0)} USD \u9592\u7F6E\uFF0C\u6BCF\u65E5\u5C11\u8CFA\u7D04 ${e.dailyShortfall.toFixed(2)} USD\uFF0C\u8ACB\u6AA2\u67E5\u653E\u8CB8\u72C0\u614B
`;
  }
  return text2;
}
async function sendTelegramMessage(botToken, chatId, text2, retries = 3) {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: text2,
          parse_mode: "HTML"
        })
      });
      const data = await res.json();
      if (data.ok) {
        return { success: true };
      }
      const errMsg = data.description ?? "Unknown Telegram error";
      if (attempt < retries) {
        await sleep2(Math.pow(2, attempt) * 1e3);
        continue;
      }
      return { success: false, error: errMsg };
    } catch (err) {
      if (attempt < retries) {
        await sleep2(Math.pow(2, attempt) * 1e3);
      } else {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return { success: false, error: errorMsg };
      }
    }
  }
  return { success: false, error: "Max retries exceeded" };
}
function sleep2(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// server/cron/daily-report.ts
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} \u903E\u6642\uFF08${ms}ms\uFF09`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
var ANALYSIS_TIMEOUT_MS = 4e3;
function optional(promise, fallback, label) {
  return withTimeout(promise, ANALYSIS_TIMEOUT_MS, label).catch((err) => {
    console.warn(`[CronJob] ${label}\u5931\u6557\uFF0C\u7565\u904E\u6548\u7387\u5206\u6790:`, err);
    return fallback;
  });
}
function buildEfficiency(results, snapshots, frrByDay, executedAt) {
  const today = utcDay(executedAt);
  const firstDay = utcDay(executedAt.getTime() - (MIN_DAYS_FOR_ALERT - 1) * 24 * 60 * 60 * 1e3);
  const out = {};
  for (const r of results) {
    if (r.error) continue;
    const income = snapshots.filter((s) => s.accountName === r.accountName).map((s) => ({
      day: utcDay(s.snapshotDate),
      interest: Number(s.interestUsd),
      principal: Number(s.principalUsd ?? 0)
    })).filter((d) => d.day >= firstDay && d.day < today);
    income.push({ day: today, interest: r.totalInterest, principal: r.principal ?? 0 });
    out[r.accountName] = computeEfficiency(income, frrByDay);
  }
  return out;
}
async function runDailyReport() {
  const startTime = Date.now();
  console.log(`[CronJob] \u958B\u59CB\u57F7\u884C\u6BCF\u65E5\u5229\u606F\u5831\u544A - ${(/* @__PURE__ */ new Date()).toISOString()}`);
  const account1Key = process.env.BITFINEX_ACCOUNT1_KEY ?? "";
  const account1Secret = process.env.BITFINEX_ACCOUNT1_SECRET ?? "";
  const account1Name = process.env.BITFINEX_ACCOUNT1_NAME ?? "\u5E33\u6236 1";
  const account2Key = process.env.BITFINEX_ACCOUNT2_KEY ?? "";
  const account2Secret = process.env.BITFINEX_ACCOUNT2_SECRET ?? "";
  const account2Name = process.env.BITFINEX_ACCOUNT2_NAME ?? "\u5E33\u6236 2";
  const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
  const telegramChatId = process.env.TELEGRAM_CHAT_ID ?? "";
  const missingVars = [];
  if (!account1Key) missingVars.push("BITFINEX_ACCOUNT1_KEY");
  if (!account1Secret) missingVars.push("BITFINEX_ACCOUNT1_SECRET");
  if (!account2Key) missingVars.push("BITFINEX_ACCOUNT2_KEY");
  if (!account2Secret) missingVars.push("BITFINEX_ACCOUNT2_SECRET");
  if (!telegramBotToken) missingVars.push("TELEGRAM_BOT_TOKEN");
  if (!telegramChatId) missingVars.push("TELEGRAM_CHAT_ID");
  if (missingVars.length > 0) {
    const errMsg = `\u7F3A\u5C11\u5FC5\u8981\u74B0\u5883\u8B8A\u6578: ${missingVars.join(", ")}`;
    console.error(`[CronJob] ${errMsg}`);
    return { success: false, error: errMsg };
  }
  console.log("[CronJob] \u4E26\u884C\u67E5\u8A62\u5169\u500B\u5E33\u6236\u5229\u606F...");
  const accounts = [
    { key: account1Key, secret: account1Secret, name: account1Name },
    { key: account2Key, secret: account2Secret, name: account2Name }
  ];
  const frrPromise = optional(
    fetchFrrHistory("fUSD").then(frrByPayoutDay),
    /* @__PURE__ */ new Map(),
    "FRR \u6B77\u53F2\u67E5\u8A62"
  );
  const historyPromise = optional(
    queryInterestSnapshots(MIN_DAYS_FOR_ALERT),
    [],
    "\u5229\u606F\u5FEB\u7167\u67E5\u8A62"
  );
  const results = await fetchAllAccountsInterest(accounts);
  for (const result of results) {
    if (result.error) {
      console.error(`[CronJob] ${result.accountName} \u67E5\u8A62\u5931\u6557: ${result.error}`);
    } else {
      console.log(`[CronJob] ${result.accountName}: ${result.totalInterest.toFixed(8)} USD (${result.entries} \u7B46)`);
    }
  }
  const executedAt = /* @__PURE__ */ new Date();
  const efficiency = buildEfficiency(results, await historyPromise, await frrPromise, executedAt);
  const message = formatInterestReport(results, executedAt, efficiency);
  console.log("[CronJob] \u767C\u9001 Telegram \u901A\u77E5...");
  const telegramResult = await sendTelegramMessage(telegramBotToken, telegramChatId, message);
  try {
    await withTimeout(
      Promise.all(
        results.filter((r) => !r.error).map(
          (r) => insertInterestSnapshot(
            executedAt,
            r.accountName,
            r.totalInterest.toString(),
            r.entries,
            r.principal && r.principal > 0 ? r.principal.toString() : null
          )
        )
      ),
      8e3,
      "\u5229\u606F\u5FEB\u7167\u5BEB\u5165"
    );
  } catch (err) {
    console.error("[CronJob] \u5229\u606F\u5FEB\u7167\u5BEB\u5165\u5931\u6557\u6216\u903E\u6642:", err);
  }
  const elapsed = ((Date.now() - startTime) / 1e3).toFixed(2);
  const mappedResults = results.map((r) => ({
    account: r.accountName,
    interest: r.totalInterest,
    entries: r.entries,
    error: r.error
  }));
  if (telegramResult.success) {
    console.log(`[CronJob] \u2705 \u5B8C\u6210 (\u8017\u6642 ${elapsed}s)`);
    return { success: true, elapsed: `${elapsed}s`, results: mappedResults };
  } else {
    console.error(`[CronJob] \u274C Telegram \u767C\u9001\u5931\u6557: ${telegramResult.error}`);
    return { success: false, error: `Telegram \u767C\u9001\u5931\u6557: ${telegramResult.error}`, results: mappedResults };
  }
}
async function dailyReportHandler(req, res) {
  const authHeader = req.headers.authorization;
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const result = await runDailyReport();
  if (result.success) {
    res.status(200).json(result);
  } else {
    res.status(500).json(result);
  }
}

// server/dashboard.ts
import { TRPCError as TRPCError3 } from "@trpc/server";
import { parse as parseCookie } from "cookie";
import { z as z2 } from "zod";

// server/lib/dashboard-auth.ts
import crypto2 from "crypto";
var DASHBOARD_COOKIE = "dashboard_session";
var SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1e3;
var MIN_PASSWORD_LENGTH = 12;
var MAX_FAILURES = 10;
var FAILURE_WINDOW_MS = 15 * 60 * 1e3;
function getDashboardPassword() {
  const password = process.env.DASHBOARD_PASSWORD ?? "";
  return password.length >= MIN_PASSWORD_LENGTH ? password : null;
}
function safeEqual(a, b) {
  const digest = (v) => crypto2.createHash("sha256").update(v).digest();
  return crypto2.timingSafeEqual(digest(a), digest(b));
}
function isPasswordCorrect(input) {
  const password = getDashboardPassword();
  return password !== null && safeEqual(input, password);
}
function sign(payload, password) {
  const key = `dashboard:${process.env.JWT_SECRET ?? ""}:${password}`;
  return crypto2.createHmac("sha256", key).update(payload).digest("base64url");
}
function createSessionToken(now = Date.now()) {
  const password = getDashboardPassword();
  if (!password) throw new Error("DASHBOARD_PASSWORD \u672A\u8A2D\u5B9A");
  const expires = String(now + SESSION_TTL_MS);
  return `${expires}.${sign(expires, password)}`;
}
function isSessionValid(token, now = Date.now()) {
  const password = getDashboardPassword();
  if (!password || !token) return false;
  const [expires, signature] = token.split(".");
  if (!expires || !signature || !safeEqual(signature, sign(expires, password)))
    return false;
  return Number(expires) > now;
}
var failures = /* @__PURE__ */ new Map();
function registerAttempt(client, now = Date.now()) {
  for (const [key, entry2] of Array.from(failures)) {
    if (entry2.resetAt <= now) failures.delete(key);
  }
  const entry = failures.get(client) ?? {
    count: 0,
    resetAt: now + FAILURE_WINDOW_MS
  };
  entry.count += 1;
  failures.set(client, entry);
  return entry.count <= MAX_FAILURES;
}
function clearAttempts(client) {
  failures.delete(client);
}

// server/dashboard.ts
var FAILED_LOGIN_DELAY_MS = 800;
function isUnlocked(req) {
  return isSessionValid(
    parseCookie(req.headers.cookie ?? "")[DASHBOARD_COOKIE]
  );
}
function cookieOptions(req) {
  return { ...getSessionCookieOptions(req), sameSite: "lax" };
}
function clientAddress(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || req.socket?.remoteAddress || "unknown";
}
var dashboardProcedure = publicProcedure.use(({ ctx, next }) => {
  if (!isUnlocked(ctx.req)) {
    throw new TRPCError3({
      code: "UNAUTHORIZED",
      message: DASHBOARD_LOCKED_MSG
    });
  }
  return next();
});
var dashboardRouter = router({
  status: publicProcedure.query(({ ctx }) => ({
    configured: getDashboardPassword() !== null,
    unlocked: isUnlocked(ctx.req)
  })),
  login: publicProcedure.input(z2.object({ password: z2.string().min(1).max(256) })).mutation(async ({ ctx, input }) => {
    if (!getDashboardPassword()) {
      throw new TRPCError3({
        code: "PRECONDITION_FAILED",
        message: "\u4F3A\u670D\u5668\u5C1A\u672A\u8A2D\u5B9A\u5BC6\u78BC"
      });
    }
    const client = clientAddress(ctx.req);
    if (!registerAttempt(client)) {
      throw new TRPCError3({
        code: "TOO_MANY_REQUESTS",
        message: "\u5617\u8A66\u6B21\u6578\u904E\u591A\uFF0C\u8ACB 15 \u5206\u9418\u5F8C\u518D\u8A66"
      });
    }
    if (!isPasswordCorrect(input.password)) {
      await new Promise(
        (resolve) => setTimeout(resolve, FAILED_LOGIN_DELAY_MS)
      );
      throw new TRPCError3({ code: "UNAUTHORIZED", message: "\u5BC6\u78BC\u932F\u8AA4" });
    }
    clearAttempts(client);
    ctx.res.cookie(DASHBOARD_COOKIE, createSessionToken(), {
      ...cookieOptions(ctx.req),
      maxAge: SESSION_TTL_MS
    });
    return { success: true };
  }),
  logout: publicProcedure.mutation(({ ctx }) => {
    ctx.res.clearCookie(DASHBOARD_COOKIE, cookieOptions(ctx.req));
    return { success: true };
  })
});

// server/routers.ts
import { z as z3 } from "zod";
var appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query((opts) => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions2 = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions2, maxAge: -1 });
      return {
        success: true
      };
    })
  }),
  dashboard: dashboardRouter,
  cron: router({
    /**
     * 手動觸發每日利息報告（需先解鎖 Dashboard）
     */
    triggerReport: dashboardProcedure.mutation(async () => {
      return await runDailyReport();
    })
  }),
  interest: router({
    /**
     * 查詢過去 N 天的利息快照
     */
    getSnapshots: dashboardProcedure.input(z3.object({ days: z3.number().int().positive().default(365) })).query(async ({ input }) => {
      return await queryInterestSnapshots(input.days);
    }),
    /**
     * 近 7 日各帳戶收益效率（實收 vs 本金全額以 FRR 出借）
     */
    getEfficiency: dashboardProcedure.query(async () => {
      const [snapshots, frr] = await Promise.all([
        queryInterestSnapshots(7),
        fetchFrrHistory("fUSD").then(frrByPayoutDay)
      ]);
      const byAccount = /* @__PURE__ */ new Map();
      for (const s of snapshots) {
        const list = byAccount.get(s.accountName) ?? [];
        list.push({
          day: utcDay(s.snapshotDate),
          interest: Number(s.interestUsd),
          principal: Number(s.principalUsd ?? 0)
        });
        byAccount.set(s.accountName, list);
      }
      return Array.from(byAccount, ([account, income]) => ({
        account,
        efficiency: computeEfficiency(income, frr)
      })).sort((a, b) => a.account.localeCompare(b.account));
    }),
    /**
     * 查詢指定帳戶過去 N 天的利息快照
     */
    getSnapshotsByAccount: dashboardProcedure.input(
      z3.object({
        accountName: z3.string(),
        days: z3.number().int().positive().default(365)
      })
    ).query(async ({ input }) => {
      return await queryInterestSnapshotsByAccount(input.accountName, input.days);
    })
  })
});

// server/_core/context.ts
async function createContext(opts) {
  let user = null;
  try {
    user = await sdk.authenticateRequest(opts.req);
  } catch (error) {
    user = null;
  }
  return {
    req: opts.req,
    res: opts.res,
    user
  };
}

// server/vercel-entry.ts
var __filename = fileURLToPath(import.meta.url);
var __dirname = path.dirname(__filename);
var app = express();
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));
registerOAuthRoutes(app);
app.post("/api/cron/daily-report", dailyReportHandler);
app.use(
  "/api/trpc",
  createExpressMiddleware({
    router: appRouter,
    createContext
  })
);
var distPath = path.resolve(__dirname, "..", "dist", "public");
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
  app.use("*", (_req, res) => {
    res.sendFile(path.resolve(distPath, "index.html"));
  });
} else {
  app.use("*", (_req, res) => {
    res.status(200).json({ status: "ok", message: "Bitfinex Daily Interest Report API" });
  });
}
var vercel_entry_default = app;
export {
  vercel_entry_default as default
};
