/**
 * 放貸收益效率（純函式）：把實收利息跟「本金全額以 FRR 出借」的應得利息相比，
 * 找出資金閒置或利率過低的狀況。
 */

/** Bitfinex 對放貸利息收取的手續費；ledger 記錄的是扣費後金額 */
export const FUNDING_FEE_RATE = 0.15;

/**
 * 低於此實收率視為異常。以 2026-05～12 的歷史紀錄回測：資金全數借出的期間，
 * 3 日滾動實收率落在 86%～112%，此門檻沒有誤報，且閒置發生後 1～5 天內會觸發。
 */
export const LOW_CAPTURE_THRESHOLD = 0.85;

/** 至少要幾天才判斷。單日實收率會因計息時點在 51%～134% 間擺盪，不可單獨採信 */
export const MIN_DAYS_FOR_ALERT = 3;

/** 本金低於單筆最低出借金額時本來就借不出去，不視為異常 */
const MIN_PRINCIPAL = 150;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Bitfinex 每日約 01:30 UTC 結算前 24 小時的放貸利息 */
const PAYOUT_OFFSET_MS = 90 * 60 * 1000;

export interface FrrPoint {
  mts: number;
  /** 每日利率小數 */
  frr: number;
}

export interface DailyIncome {
  /** 快照的 UTC 日期，YYYY-MM-DD */
  day: string;
  interest: number;
  principal: number;
}

export interface Efficiency {
  /** 納入計算的天數 */
  days: number;
  /** 實收年化 %（已扣手續費） */
  netApy: number;
  /** 同期 FRR 扣手續費後的年化 % */
  frrNetApy: number;
  /** 實收率：實收 ÷ 全額以 FRR 出借的應得利息 */
  capture: number;
  /** 少賺的部分換算成閒置本金（假設已借出的部分都拿到 FRR） */
  idleEquivalent: number;
  /** 平均每日少賺多少 */
  dailyShortfall: number;
  alert: boolean;
}

export function utcDay(date: Date | number): string {
  return new Date(date).toISOString().slice(0, 10);
}

/** 把每小時 FRR 彙整成「各結算日對應的前 24 小時平均 FRR」 */
export function frrByPayoutDay(points: FrrPoint[]): Map<string, number> {
  const sums = new Map<string, { sum: number; n: number }>();
  for (const { mts, frr } of points) {
    // 結算日 D 涵蓋 D-1 01:30 ~ D 01:30
    const day = utcDay(mts - PAYOUT_OFFSET_MS + DAY_MS);
    const acc = sums.get(day) ?? { sum: 0, n: 0 };
    acc.sum += frr;
    acc.n += 1;
    sums.set(day, acc);
  }
  return new Map(Array.from(sums, ([day, { sum, n }]) => [day, sum / n]));
}

/**
 * 計算收益效率。缺本金或缺 FRR 的日子會略過；完全沒有可用資料時回傳 null。
 */
export function computeEfficiency(
  income: DailyIncome[],
  frrByDay: Map<string, number>
): Efficiency | null {
  const usable = income
    .filter((d) => d.principal > 0 && (frrByDay.get(d.day) ?? 0) > 0)
    .sort((a, b) => a.day.localeCompare(b.day));
  if (usable.length === 0) return null;

  let interest = 0;
  let expected = 0;
  let principal = 0;
  for (const d of usable) {
    interest += d.interest;
    expected += d.principal * frrByDay.get(d.day)! * (1 - FUNDING_FEE_RATE);
    principal += d.principal;
  }

  const days = usable.length;
  const latest = usable[days - 1];
  const capture = interest / expected;

  return {
    days,
    netApy: (interest / principal) * 365 * 100,
    frrNetApy: (expected / principal) * 365 * 100,
    capture,
    idleEquivalent: Math.max(0, 1 - capture) * latest.principal,
    dailyShortfall: Math.max(0, expected - interest) / days,
    alert:
      latest.principal >= MIN_PRINCIPAL &&
      // 整天零利息在正常出借時不會發生，不必等滿天數
      (latest.interest === 0 ||
        (days >= MIN_DAYS_FOR_ALERT && capture < LOW_CAPTURE_THRESHOLD)),
  };
}
