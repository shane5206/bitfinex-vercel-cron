import type { InterestResult } from "./bitfinex";
import type { Efficiency } from "./funding-efficiency";

/**
 * 跳脫 Telegram HTML 模式的保留字元。
 * 外部錯誤訊息可能夾帶 HTML（例如 Bitfinex 回傳 502 錯誤頁），未跳脫會讓整則訊息被拒收。
 */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 格式化每日利息報告訊息
 */
export function formatInterestReport(
  results: InterestResult[],
  executedAt: Date,
  efficiency: Record<string, Efficiency | null> = {}
): string {
  const dateStr = executedAt.toLocaleString("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  const totalInterest = results.reduce((sum, r) => sum + r.totalInterest, 0);
  const successCount = results.filter((r) => !r.error).length;

  let message = `📊 <b>Bitfinex 每日利息報告</b>\n`;
  message += `🗓 <i>${dateStr} (台灣時間)</i>\n\n`;

  for (const result of results) {
    if (result.error) {
      message += `<b>${escapeHtml(result.accountName)}:</b>\n`;
      message += `❌ 查詢失敗: ${escapeHtml(result.error)}\n\n`;
    } else {
      message += `<b>${escapeHtml(result.accountName)}:</b>\n`;
      message += `💰 ${result.totalInterest.toFixed(8)} ${result.currency}`;
      message += result.entries > 0 ? ` (${result.entries} 筆)\n` : `\n`;
      message += formatEfficiency(efficiency[result.accountName]);
      message += `\n`;
    }
  }

  message += `━━━━━━━━━━━━━━━━━━━━━━━━━━\n`;
  message += `📈 <b>今日總利息:</b>\n`;
  message += `🎯 <b>${totalInterest.toFixed(8)} USD</b>\n`;
  message += `<i>成功查詢 ${successCount}/${results.length} 個帳戶</i>`;

  return message;
}

function formatEfficiency(e: Efficiency | null | undefined): string {
  if (!e) return "";

  let text =
    `📐 近 ${e.days} 日年化 ${e.netApy.toFixed(2)}%` +
    `（FRR 淨值 ${e.frrNetApy.toFixed(2)}%，實收率 ${(e.capture * 100).toFixed(0)}%）\n`;
  if (e.alert) {
    text +=
      `⚠️ <b>收益偏低</b>：約等於 ${e.idleEquivalent.toFixed(0)} USD 閒置，` +
      `每日少賺約 ${e.dailyShortfall.toFixed(2)} USD，請檢查放貸狀態\n`;
  }
  return text;
}

/**
 * 透過 Telegram Bot API 發送訊息，支援重試
 */
export async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string,
  retries = 3
): Promise<{ success: boolean; error?: string }> {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: "HTML",
        }),
      });

      const data = await res.json() as { ok: boolean; description?: string };

      if (data.ok) {
        return { success: true };
      }

      const errMsg = data.description ?? "Unknown Telegram error";
      if (attempt < retries) {
        await sleep(Math.pow(2, attempt) * 1000);
        continue;
      }
      return { success: false, error: errMsg };
    } catch (err) {
      if (attempt < retries) {
        await sleep(Math.pow(2, attempt) * 1000);
      } else {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return { success: false, error: errorMsg };
      }
    }
  }

  return { success: false, error: "Max retries exceeded" };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
