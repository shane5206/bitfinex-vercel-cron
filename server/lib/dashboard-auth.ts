/**
 * Dashboard 密碼保護：單一共用密碼（DASHBOARD_PASSWORD）+ 簽章 cookie，不需資料庫。
 * 未設定密碼或密碼過短時一律鎖住，避免部署漏設變數時又變回公開。
 */
import crypto from "crypto";

export const DASHBOARD_COOKIE = "dashboard_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 無伺服器環境無法可靠限制全域嘗試次數，因此以密碼長度作為主要防線 */
export const MIN_PASSWORD_LENGTH = 12;

const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

/** 取得有效的密碼設定；未設定或過短時回傳 null */
export function getDashboardPassword(): string | null {
  const password = process.env.DASHBOARD_PASSWORD ?? "";
  return password.length >= MIN_PASSWORD_LENGTH ? password : null;
}

function safeEqual(a: string, b: string): boolean {
  // 先雜湊成等長再比對，避免從長度或比對時間洩漏資訊
  const digest = (v: string) => crypto.createHash("sha256").update(v).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

export function isPasswordCorrect(input: string): boolean {
  const password = getDashboardPassword();
  return password !== null && safeEqual(input, password);
}

/** 簽章金鑰由密碼衍生，因此更換密碼會讓所有既有登入立即失效 */
function sign(payload: string, password: string): string {
  const key = `dashboard:${process.env.JWT_SECRET ?? ""}:${password}`;
  return crypto.createHmac("sha256", key).update(payload).digest("base64url");
}

export function createSessionToken(now = Date.now()): string {
  const password = getDashboardPassword();
  if (!password) throw new Error("DASHBOARD_PASSWORD 未設定");
  const expires = String(now + SESSION_TTL_MS);
  return `${expires}.${sign(expires, password)}`;
}

export function isSessionValid(
  token: string | undefined,
  now = Date.now()
): boolean {
  const password = getDashboardPassword();
  if (!password || !token) return false;

  const [expires, signature] = token.split(".");
  if (!expires || !signature || !safeEqual(signature, sign(expires, password)))
    return false;
  return Number(expires) > now;
}

const failures = new Map<string, { count: number; resetAt: number }>();

/**
 * 登記一次登入嘗試，超過上限時回傳 false。
 * 以單一執行個體的記憶體計數，屬盡力而為；登入成功後應呼叫 clearAttempts。
 */
export function registerAttempt(client: string, now = Date.now()): boolean {
  for (const [key, entry] of Array.from(failures)) {
    if (entry.resetAt <= now) failures.delete(key);
  }
  const entry = failures.get(client) ?? {
    count: 0,
    resetAt: now + FAILURE_WINDOW_MS,
  };
  entry.count += 1;
  failures.set(client, entry);
  return entry.count <= MAX_FAILURES;
}

export function clearAttempts(client: string): void {
  failures.delete(client);
}
