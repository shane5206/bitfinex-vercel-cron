import { TRPCError } from "@trpc/server";
import { parse as parseCookie } from "cookie";
import { z } from "zod";
import { DASHBOARD_LOCKED_MSG } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import type { TrpcContext } from "./_core/context";
import { publicProcedure, router } from "./_core/trpc";
import {
  DASHBOARD_COOKIE,
  SESSION_TTL_MS,
  clearAttempts,
  createSessionToken,
  getDashboardPassword,
  isPasswordCorrect,
  isSessionValid,
  registerAttempt,
} from "./lib/dashboard-auth";

const FAILED_LOGIN_DELAY_MS = 800;

function isUnlocked(req: TrpcContext["req"]): boolean {
  return isSessionValid(
    parseCookie(req.headers.cookie ?? "")[DASHBOARD_COOKIE]
  );
}

/** lax：從其他網站發出的 POST 不會帶上 cookie，避免被誘導觸發報告 */
function cookieOptions(req: TrpcContext["req"]) {
  return { ...getSessionCookieOptions(req), sameSite: "lax" as const };
}

/** Vercel 會覆寫 x-forwarded-for，因此第一個位址可視為真實來源 */
function clientAddress(req: TrpcContext["req"]): string {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
    ?.split(",")[0]
    ?.trim();
  return first || req.socket?.remoteAddress || "unknown";
}

/** 需先以密碼解鎖 Dashboard 才能呼叫的 procedure */
export const dashboardProcedure = publicProcedure.use(({ ctx, next }) => {
  if (!isUnlocked(ctx.req)) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: DASHBOARD_LOCKED_MSG,
    });
  }
  return next();
});

export const dashboardRouter = router({
  status: publicProcedure.query(({ ctx }) => ({
    configured: getDashboardPassword() !== null,
    unlocked: isUnlocked(ctx.req),
  })),

  login: publicProcedure
    .input(z.object({ password: z.string().min(1).max(256) }))
    .mutation(async ({ ctx, input }) => {
      if (!getDashboardPassword()) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "伺服器尚未設定密碼",
        });
      }

      const client = clientAddress(ctx.req);
      if (!registerAttempt(client)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "嘗試次數過多，請 15 分鐘後再試",
        });
      }
      if (!isPasswordCorrect(input.password)) {
        await new Promise(resolve =>
          setTimeout(resolve, FAILED_LOGIN_DELAY_MS)
        );
        throw new TRPCError({ code: "UNAUTHORIZED", message: "密碼錯誤" });
      }

      clearAttempts(client);
      ctx.res.cookie(DASHBOARD_COOKIE, createSessionToken(), {
        ...cookieOptions(ctx.req),
        maxAge: SESSION_TTL_MS,
      });
      return { success: true } as const;
    }),

  logout: publicProcedure.mutation(({ ctx }) => {
    ctx.res.clearCookie(DASHBOARD_COOKIE, cookieOptions(ctx.req));
    return { success: true } as const;
  }),
});
