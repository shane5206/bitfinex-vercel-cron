import { describe, expect, it } from "vitest";
import type { InterestSnapshot } from "../drizzle/schema";
import { buildEfficiency } from "./cron/daily-report";
import {
  FUNDING_FEE_RATE,
  computeEfficiency,
  frrByPayoutDay,
  type DailyIncome,
} from "./lib/funding-efficiency";
import { formatInterestReport } from "./lib/telegram";

const FRR = 0.0003;
const PRINCIPAL = 1000;
const FULL = PRINCIPAL * FRR * (1 - FUNDING_FEE_RATE);
const DAYS = ["2026-01-01", "2026-01-02", "2026-01-03"];
const frr = new Map(DAYS.map((d) => [d, FRR]));
const income = (ratios: number[]): DailyIncome[] =>
  ratios.map((r, i) => ({ day: DAYS[i], interest: FULL * r, principal: PRINCIPAL }));

describe("frrByPayoutDay", () => {
  it("應以 01:30 UTC 結算點切分日期", () => {
    const at = (iso: string) => Date.parse(iso);
    const map = frrByPayoutDay([
      { mts: at("2026-01-01T01:29:00Z"), frr: 1 },
      { mts: at("2026-01-01T01:30:00Z"), frr: 2 },
      { mts: at("2026-01-02T01:29:00Z"), frr: 4 },
      { mts: at("2026-01-02T01:30:00Z"), frr: 9 },
    ]);
    expect(map.get("2026-01-01")).toBe(1);
    expect(map.get("2026-01-02")).toBe(3);
    expect(map.get("2026-01-03")).toBe(9);
  });
});

describe("computeEfficiency", () => {
  it("全額以 FRR 借出時實收率為 100%，不警示", () => {
    const e = computeEfficiency(income([1, 1, 1]), frr)!;
    expect(e.capture).toBeCloseTo(1, 10);
    expect(e.netApy).toBeCloseTo(e.frrNetApy, 10);
    expect(e.alert).toBe(false);
  });

  it("單日計息時點造成的擺盪不應誤報", () => {
    expect(computeEfficiency(income([1.3, 0.6, 1.05]), frr)!.alert).toBe(false);
    expect(computeEfficiency(income([0.6]), frr)!.alert).toBe(false);
  });

  it("持續 25% 閒置應警示並估出閒置金額", () => {
    const e = computeEfficiency(income([0.75, 0.75, 0.75]), frr)!;
    expect(e.alert).toBe(true);
    expect(e.idleEquivalent).toBeCloseTo(250, 6);
    expect(e.dailyShortfall).toBeCloseTo(FULL * 0.25, 10);
  });

  it("整天零利息應立即警示", () => {
    expect(computeEfficiency(income([0]), frr)!.alert).toBe(true);
  });

  it("本金低於最低出借金額時不警示", () => {
    const tiny = [{ day: DAYS[0], interest: 0, principal: 100 }];
    expect(computeEfficiency(tiny, frr)!.alert).toBe(false);
  });

  it("缺本金或缺 FRR 時應回傳 null", () => {
    expect(computeEfficiency(income([1]), new Map())).toBeNull();
    expect(computeEfficiency([{ day: DAYS[0], interest: 1, principal: 0 }], frr)).toBeNull();
  });
});

describe("每日報告整合", () => {
  const snap = (day: string, interest: number): InterestSnapshot => ({
    id: 1,
    snapshotDate: new Date(`${day}T04:00:00Z`),
    accountName: "A",
    interestUsd: String(interest),
    interestCount: 1,
    principalUsd: String(PRINCIPAL),
    createdAt: new Date(),
  });
  const now = new Date("2026-01-03T04:00:00Z");
  const today = {
    accountName: "A",
    totalInterest: FULL * 0.5,
    principal: PRINCIPAL,
    currency: "USD",
    entries: 1,
  };

  it("應合併過去快照與今日結果，同日快照以今日查詢為準", () => {
    const history = [snap("2026-01-01", FULL), snap("2026-01-02", FULL), snap("2026-01-03", 99)];
    const e = buildEfficiency([today], history, frr, now).A!;
    expect(e.days).toBe(3);
    expect(e.capture).toBeCloseTo(2.5 / 3, 10);

    const message = formatInterestReport([today], now, { A: e });
    expect(message).toContain("實收率 83%");
    expect(message).toContain("收益偏低");
  });

  it("輔助資料全部取不到時，報告仍應正常產生", () => {
    const efficiency = buildEfficiency([today], [], new Map(), now);
    const message = formatInterestReport([today], now, efficiency);
    expect(message).toContain("今日總利息");
    expect(message).not.toContain("實收率");
  });

  it("錯誤訊息夾帶 HTML 時應跳脫，避免 Telegram 拒收", () => {
    const failed = { ...today, error: "Unexpected token '<', \"<html>\"" };
    const message = formatInterestReport([failed], now);
    expect(message).toContain("&lt;html&gt;");
    expect(message).not.toContain("<html>");
  });
});
