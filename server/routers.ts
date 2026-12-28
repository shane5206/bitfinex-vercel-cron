import { COOKIE_NAME } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, router } from "./_core/trpc";
import { runDailyReport } from "./cron/daily-report";
import { dashboardProcedure, dashboardRouter } from "./dashboard";
import { queryInterestSnapshots, queryInterestSnapshotsByAccount } from "./db";
import { fetchFrrHistory } from "./lib/funding";
import { computeEfficiency, frrByPayoutDay, utcDay, type DailyIncome } from "./lib/funding-efficiency";
import { z } from "zod";

export const appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query((opts) => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return {
        success: true,
      } as const;
    }),
  }),

  dashboard: dashboardRouter,

  cron: router({
    /**
     * 手動觸發每日利息報告（需先解鎖 Dashboard）
     */
    triggerReport: dashboardProcedure.mutation(async () => {
      return await runDailyReport();
    }),
  }),

  interest: router({
    /**
     * 查詢過去 N 天的利息快照
     */
    getSnapshots: dashboardProcedure
      .input(z.object({ days: z.number().int().positive().default(365) }))
      .query(async ({ input }) => {
        return await queryInterestSnapshots(input.days);
      }),

    /**
     * 近 7 日各帳戶收益效率（實收 vs 本金全額以 FRR 出借）
     */
    getEfficiency: dashboardProcedure.query(async () => {
      const [snapshots, frr] = await Promise.all([
        queryInterestSnapshots(7),
        fetchFrrHistory("fUSD").then(frrByPayoutDay),
      ]);

      const byAccount = new Map<string, DailyIncome[]>();
      for (const s of snapshots) {
        const list = byAccount.get(s.accountName) ?? [];
        list.push({
          day: utcDay(s.snapshotDate),
          interest: Number(s.interestUsd),
          principal: Number(s.principalUsd ?? 0),
        });
        byAccount.set(s.accountName, list);
      }

      return Array.from(byAccount, ([account, income]) => ({
        account,
        efficiency: computeEfficiency(income, frr),
      })).sort((a, b) => a.account.localeCompare(b.account));
    }),

    /**
     * 查詢指定帳戶過去 N 天的利息快照
     */
    getSnapshotsByAccount: dashboardProcedure
      .input(
        z.object({
          accountName: z.string(),
          days: z.number().int().positive().default(365),
        })
      )
      .query(async ({ input }) => {
        return await queryInterestSnapshotsByAccount(input.accountName, input.days);
      }),
  }),
});

export type AppRouter = typeof appRouter;
