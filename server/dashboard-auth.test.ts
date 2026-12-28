import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_LOCKED_MSG } from "../shared/const";
import type { TrpcContext } from "./_core/context";
import cronHandler from "./cron-vercel-entry";
import { runDailyReport } from "./cron/daily-report";
import {
  DASHBOARD_COOKIE,
  SESSION_TTL_MS,
  createSessionToken,
  isSessionValid,
} from "./lib/dashboard-auth";
import { appRouter } from "./routers";

vi.mock("./cron/daily-report", () => ({ runDailyReport: vi.fn(async () => ({ success: true })) }));

const PASSWORD = "correct-horse-battery";

function client(cookie?: string, ip = "1.1.1.1") {
  const setCookie = vi.fn();
  const ctx = {
    user: null,
    req: { protocol: "https", headers: { cookie, "x-forwarded-for": ip } },
    res: { cookie: setCookie, clearCookie: vi.fn() },
  } as unknown as TrpcContext;
  return { api: appRouter.createCaller(ctx), setCookie };
}

beforeEach(() => {
  vi.stubEnv("DASHBOARD_PASSWORD", PASSWORD);
  vi.stubEnv("DATABASE_URL", "");
  vi.mocked(runDailyReport).mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe("未解鎖時", () => {
  it("所有收益查詢與手動觸發都應被拒絕", async () => {
    const { api } = client();
    const calls = [
      () => api.interest.getSnapshots({ days: 365 }),
      () => api.interest.getSnapshotsByAccount({ accountName: "A", days: 1 }),
      () => api.interest.getEfficiency(),
      () => api.cron.triggerReport(),
    ];
    for (const call of calls) await expect(call()).rejects.toThrow(DASHBOARD_LOCKED_MSG);
    expect(runDailyReport).not.toHaveBeenCalled();
  });

  it.each([["未設定", ""], ["過短", "short"]])("密碼%s時應鎖住且無法登入", async (_l, value) => {
    vi.stubEnv("DASHBOARD_PASSWORD", value);
    const { api } = client();
    expect(await api.dashboard.status()).toEqual({ configured: false, unlocked: false });
    await expect(api.dashboard.login({ password: value || "x" })).rejects.toThrow("尚未設定");
    await expect(api.interest.getSnapshots({ days: 1 })).rejects.toThrow(DASHBOARD_LOCKED_MSG);
  });
});

describe("登入", () => {
  it("密碼正確應取得 httpOnly cookie 並可存取資料", async () => {
    const { api, setCookie } = client();
    await api.dashboard.login({ password: PASSWORD });

    const [name, token, options] = setCookie.mock.calls[0];
    expect(name).toBe(DASHBOARD_COOKIE);
    expect(options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax" });

    const unlocked = client(`${DASHBOARD_COOKIE}=${token}`).api;
    expect(await unlocked.dashboard.status()).toEqual({ configured: true, unlocked: true });
    expect(await unlocked.interest.getSnapshots({ days: 1 })).toEqual([]);
    await unlocked.cron.triggerReport();
    expect(runDailyReport).toHaveBeenCalledOnce();
  });

  it("密碼錯誤不得發出 cookie，連續失敗後應暫停該來源", async () => {
    const { api, setCookie } = client(undefined, "2.2.2.2");
    const results = await Promise.allSettled(
      Array.from({ length: 11 }, () => api.dashboard.login({ password: "wrong" }))
    );
    const messages = results.map((r) => (r.status === "rejected" ? r.reason.message : "ok"));
    expect(messages.filter((m) => m === "密碼錯誤")).toHaveLength(10);
    expect(messages[10]).toContain("嘗試次數過多");
    await expect(api.dashboard.login({ password: PASSWORD })).rejects.toThrow("嘗試次數過多");
    expect(setCookie).not.toHaveBeenCalled();

    // 其他來源不受影響
    await expect(client(undefined, "3.3.3.3").api.dashboard.login({ password: PASSWORD })).resolves.toBeTruthy();
  });
});

describe("登入憑證", () => {
  it("應在到期後失效", () => {
    const token = createSessionToken(0);
    expect(isSessionValid(token, SESSION_TTL_MS - 1)).toBe(true);
    expect(isSessionValid(token, SESSION_TTL_MS)).toBe(false);
  });

  it("竄改到期時間或更換密碼後應失效", () => {
    const token = createSessionToken();
    const [, signature] = token.split(".");
    expect(isSessionValid(`9999999999999.${signature}`)).toBe(false);
    expect(isSessionValid("garbage")).toBe(false);
    vi.stubEnv("DASHBOARD_PASSWORD", "another-long-password");
    expect(isSessionValid(token)).toBe(false);
  });
});

describe("每日報告 HTTP 端點", () => {
  const call = async (authorization?: string) => {
    let code = 0;
    await cronHandler(
      { headers: { authorization } },
      { status: (c) => ((code = c), { json: () => {} }), json: () => {} }
    );
    return code;
  };

  it("未設定 CRON_SECRET 時應拒絕，設定後只接受正確密鑰", async () => {
    vi.stubEnv("CRON_SECRET", "");
    expect(await call()).toBe(401);
    expect(await call("Bearer ")).toBe(401);
    vi.stubEnv("CRON_SECRET", "s3cret");
    expect(await call("Bearer nope")).toBe(401);
    expect(runDailyReport).not.toHaveBeenCalled();
    expect(await call("Bearer s3cret")).toBe(200);
  });
});
