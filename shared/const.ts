export const COOKIE_NAME = "app_session_id";
export const ONE_YEAR_MS = 1000 * 60 * 60 * 24 * 365;
export const AXIOS_TIMEOUT_MS = 30_000;
export const UNAUTHED_ERR_MSG = 'Please login (10001)';
/** Dashboard 未解鎖；刻意與 UNAUTHED_ERR_MSG 不同，避免前端誤導向 OAuth 登入 */
export const DASHBOARD_LOCKED_MSG = 'Dashboard locked (10003)';
export const NOT_ADMIN_ERR_MSG = 'You do not have required permission (10002)';
