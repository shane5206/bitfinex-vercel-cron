import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFundingBot } from "./cron/funding-bot";
import { submitFundingOffer } from "./lib/funding";

const FRR = 0.0004;

interface Call {
  path: string;
  body: Record<string, unknown>;
}

/** 以假的 Bitfinex 回應執行機器人，並記錄送出的寫入請求 */
function mockBitfinex(available: number, offers: unknown[][]): Call[] {
  const writes: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const json = (data: unknown) => new Response(JSON.stringify(data));

      if (path === "/v2/tickers") return json([["fUSD", FRR]]);
      if (path.endsWith("/r/wallets")) return json([["funding", "USD", 5000, 0, available]]);
      if (path.includes("/r/funding/offers")) return json(offers);

      writes.push({ path, body: JSON.parse(String(init?.body)) });
      return json([0, "fon-req", null, null, [], null, "SUCCESS", "ok"]);
    })
  );
  return writes;
}

const offerRow = (id: number, type: string, amount: number, rate: number, period: number) => [
  id, "fUSD", 0, 0, amount, amount, type, null, null, 0, "ACTIVE", null, null, null, rate, period,
];

describe("runFundingBot 下單內容", () => {
  beforeEach(() => {
    vi.stubEnv("FUNDING_BOT_ENABLED", "true");
    vi.stubEnv("FUNDING_BOT_DRY_RUN", "false");
    vi.stubEnv("FUNDING_BOT_NOTIFY", "never");
    vi.stubEnv("FUNDING_BOT_ACCOUNTS", "1");
    vi.stubEnv("FUNDING_BOT_ACCOUNT1_KEY", "key");
    vi.stubEnv("FUNDING_BOT_ACCOUNT1_SECRET", "secret");
    // 舊部署可能留有的設定，不得影響 FRR 模式
    vi.stubEnv("FUNDING_BOT_PERIOD_DAYS", "2");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("預設應送出 30 天期、偏移量 0 的 FRR 浮動單", async () => {
    const writes = mockBitfinex(1000, []);
    const result = await runFundingBot();

    expect(result.success).toBe(true);
    expect(writes).toEqual([
      {
        path: "/v2/auth/w/funding/offer/submit",
        body: {
          type: "FRRDELTAVAR",
          symbol: "fUSD",
          amount: "1000.00",
          rate: "0.00000000",
          period: 30,
        },
      },
    ]);
    // 報告應顯示實際利率，而不是偏移量 0
    expect(result.accounts[0].currencies[0].planned?.[0].rateApy).toBeCloseTo(14.6, 5);
  });

  it("已在排隊的 FRR 單不應被撤銷", async () => {
    const writes = mockBitfinex(100, [offerRow(7, "FRRDELTAVAR", 900, 0, 30)]);
    await runFundingBot();
    expect(writes).toEqual([]);
  });

  it("dry-run 不得送出任何寫入請求", async () => {
    vi.stubEnv("FUNDING_BOT_DRY_RUN", "true");
    const writes = mockBitfinex(1000, [offerRow(7, "LIMIT", 500, FRR, 2)]);
    const result = await runFundingBot();
    expect(writes).toEqual([]);
    expect(result.accounts[0].currencies[0].note).toContain("dry-run");
  });
});

describe("submitFundingOffer 重試安全性", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("網路錯誤時不得重送，避免重複掛單", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("socket hang up"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      submitFundingOffer("k", "s", "fUSD", "FRRDELTAVAR", 200, 0, 30)
    ).rejects.toThrow("socket hang up");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
