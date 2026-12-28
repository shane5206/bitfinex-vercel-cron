import type { Request, Response } from "express";
import { fetchAllAccountsInterest, type InterestResult } from "../lib/bitfinex";
import { fetchFrrHistory } from "../lib/funding";
import {
  MIN_DAYS_FOR_ALERT,
  computeEfficiency,
  frrByPayoutDay,
  utcDay,
  type DailyIncome,
  type Efficiency,
} from "../lib/funding-efficiency";
import { formatInterestReport, sendTelegramMessage } from "../lib/telegram";
import { insertInterestSnapshot, queryInterestSnapshots } from "../db";
import type { InterestSnapshot } from "../../drizzle/schema";

export interface ReportResult {
  success: boolean;
  elapsed?: string;
  results?: { account: string; interest: number; entries: number; error?: string }[];
  error?: string;
}

// 為 Promise 加上逾時保護，避免緩慢的資料庫寫入拖住整個 serverless 執行
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 逾時（${ms}ms）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 效率分析的輔助資料最多等這麼久；逾時就略過分析，不可拖延通知 */
const ANALYSIS_TIMEOUT_MS = 4000;

/** 輔助資料：失敗或逾時一律回退預設值，絕不影響主要通知 */
function optional<T>(promise: Promise<T>, fallback: T, label: string): Promise<T> {
  return withTimeout(promise, ANALYSIS_TIMEOUT_MS, label).catch((err) => {
    console.warn(`[CronJob] ${label}失敗，略過效率分析:`, err);
    return fallback;
  });
}

/** 以「過去幾日快照 + 今日結果」計算各帳戶的滾動收益效率 */
export function buildEfficiency(
  results: InterestResult[],
  snapshots: InterestSnapshot[],
  frrByDay: Map<string, number>,
  executedAt: Date
): Record<string, Efficiency | null> {
  const today = utcDay(executedAt);
  const firstDay = utcDay(executedAt.getTime() - (MIN_DAYS_FOR_ALERT - 1) * 24 * 60 * 60 * 1000);
  const out: Record<string, Efficiency | null> = {};

  for (const r of results) {
    if (r.error) continue;
    const income: DailyIncome[] = snapshots
      .filter((s) => s.accountName === r.accountName)
      .map((s) => ({
        day: utcDay(s.snapshotDate),
        interest: Number(s.interestUsd),
        principal: Number(s.principalUsd ?? 0),
      }))
      // 同日重複執行時以本次查詢結果為準
      .filter((d) => d.day >= firstDay && d.day < today);
    income.push({ day: today, interest: r.totalInterest, principal: r.principal ?? 0 });
    out[r.accountName] = computeEfficiency(income, frrByDay);
  }

  return out;
}

/**
 * 核心邏輯：執行每日利息報告並發送 Telegram
 * 可被 Vercel Cron HTTP handler 和 tRPC mutation 共用
 */
export async function runDailyReport(): Promise<ReportResult> {
  const startTime = Date.now();
  console.log(`[CronJob] 開始執行每日利息報告 - ${new Date().toISOString()}`);

  const account1Key = process.env.BITFINEX_ACCOUNT1_KEY ?? "";
  const account1Secret = process.env.BITFINEX_ACCOUNT1_SECRET ?? "";
  const account1Name = process.env.BITFINEX_ACCOUNT1_NAME ?? "帳戶 1";
  const account2Key = process.env.BITFINEX_ACCOUNT2_KEY ?? "";
  const account2Secret = process.env.BITFINEX_ACCOUNT2_SECRET ?? "";
  const account2Name = process.env.BITFINEX_ACCOUNT2_NAME ?? "帳戶 2";
  const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
  const telegramChatId = process.env.TELEGRAM_CHAT_ID ?? "";

  const missingVars: string[] = [];
  if (!account1Key) missingVars.push("BITFINEX_ACCOUNT1_KEY");
  if (!account1Secret) missingVars.push("BITFINEX_ACCOUNT1_SECRET");
  if (!account2Key) missingVars.push("BITFINEX_ACCOUNT2_KEY");
  if (!account2Secret) missingVars.push("BITFINEX_ACCOUNT2_SECRET");
  if (!telegramBotToken) missingVars.push("TELEGRAM_BOT_TOKEN");
  if (!telegramChatId) missingVars.push("TELEGRAM_CHAT_ID");

  if (missingVars.length > 0) {
    const errMsg = `缺少必要環境變數: ${missingVars.join(", ")}`;
    console.error(`[CronJob] ${errMsg}`);
    return { success: false, error: errMsg };
  }

  console.log("[CronJob] 並行查詢兩個帳戶利息...");
  const accounts = [
    { key: account1Key, secret: account1Secret, name: account1Name },
    { key: account2Key, secret: account2Secret, name: account2Name },
  ];
  // 與帳戶查詢並行啟動，正常情況下不增加總耗時
  const frrPromise = optional(
    fetchFrrHistory("fUSD").then(frrByPayoutDay),
    new Map<string, number>(),
    "FRR 歷史查詢"
  );
  const historyPromise = optional(
    queryInterestSnapshots(MIN_DAYS_FOR_ALERT),
    [] as InterestSnapshot[],
    "利息快照查詢"
  );
  const results = await fetchAllAccountsInterest(accounts);

  for (const result of results) {
    if (result.error) {
      console.error(`[CronJob] ${result.accountName} 查詢失敗: ${result.error}`);
    } else {
      console.log(`[CronJob] ${result.accountName}: ${result.totalInterest.toFixed(8)} USD (${result.entries} 筆)`);
    }
  }

  const executedAt = new Date();

  // 先發送 Telegram 通知（主要功能），確保不被後續資料庫寫入阻擋或延誤
  const efficiency = buildEfficiency(results, await historyPromise, await frrPromise, executedAt);
  const message = formatInterestReport(results, executedAt, efficiency);
  console.log("[CronJob] 發送 Telegram 通知...");
  const telegramResult = await sendTelegramMessage(telegramBotToken, telegramChatId, message);

  // 發送後再持久化每日利息快照（次要功能，盡力而為；失敗或逾時不影響通知）
  try {
    await withTimeout(
      Promise.all(
        results
          .filter((r) => !r.error)
          .map((r) =>
            insertInterestSnapshot(
              executedAt,
              r.accountName,
              r.totalInterest.toString(),
              r.entries,
              r.principal && r.principal > 0 ? r.principal.toString() : null
            )
          )
      ),
      8000,
      "利息快照寫入"
    );
  } catch (err) {
    console.error("[CronJob] 利息快照寫入失敗或逾時:", err);
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
  const mappedResults = results.map((r) => ({
    account: r.accountName,
    interest: r.totalInterest,
    entries: r.entries,
    error: r.error,
  }));

  if (telegramResult.success) {
    console.log(`[CronJob] ✅ 完成 (耗時 ${elapsed}s)`);
    return { success: true, elapsed: `${elapsed}s`, results: mappedResults };
  } else {
    console.error(`[CronJob] ❌ Telegram 發送失敗: ${telegramResult.error}`);
    return { success: false, error: `Telegram 發送失敗: ${telegramResult.error}`, results: mappedResults };
  }
}


/**
 * Vercel Cron Job HTTP Handler
 * 每天台灣時間 12:00 (UTC 04:00) 執行
 * 安全性：Vercel 會在請求頭中加入 Authorization: Bearer {CRON_SECRET}
 */
export async function dailyReportHandler(req: Request, res: Response): Promise<void> {
  const authHeader = req.headers.authorization;
  const cronSecret = process.env.CRON_SECRET;
  // 回應含利息資料且會發送通知，因此未設定 CRON_SECRET 時一律拒絕，不可放行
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
