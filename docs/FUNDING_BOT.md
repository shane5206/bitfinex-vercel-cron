# Bitfinex 放貸機器人設定指南

自動把 funding 錢包的閒置資金以 **FRR 浮動單**（30 天期）掛出去，避免資金空轉。

## 運作方式

每次執行會依序做這幾件事：

1. 讀取當前 FRR（公開端點，不需簽名）
2. 讀取 funding 錢包的**可動用餘額**
3. 讀取尚未成交的掛單（已借出的資金屬於 credits，無法撤銷，也不會被動到）
4. 以「可動用餘額 + 未成交掛單」為可佈署資金，算出要掛的單
5. 已在排隊的 FRR 單**一律保留**，只把新回來的閒置資金補掛上去（避免失去排隊順位）
6. 固定利率舊單、天期過短的 FRR 單會撤掉換成 FRR 單
7. 視設定發送 Telegram 摘要

## 安全設計

| 機制 | 說明 |
| --- | --- |
| 預設關閉 | 未設 `FUNDING_BOT_ENABLED=true` 完全不執行 |
| 預設 dry-run | 即使啟用，預設只計算與記錄，**不會真的下單** |
| 絕對利率下限 | FRR 低於 `FUNDING_BOT_MIN_RATE_APY` 時不掛 FRR 單，改掛在下限價位的固定利率單。注意：**已借出**的 FRR 浮動貸款之後仍會隨市場下降 |
| 相對利率下限 | （LIMIT 模式）絕不低於 `FRR × FUNDING_BOT_FRR_FLOOR_MULT` |
| 下限向上取整 | 報價四捨五入後仍不會跌破下限 |
| FRR 異常保護 | FRR 非正數或 NaN 時不掛任何單 |
| 端點強制驗證 | 未設 `CRON_SECRET` 時端點直接停用 |
| 不重複下單 | 送單遇到網路錯誤時不重送（無法確認是否已成立），由下一次排程修正 |
| 序列化請求 | 同一把 key 的請求依序送出，避免 `nonce: small` |

## 一、建立專用 API 金鑰（重要）

到 Bitfinex → API Keys 新建一把金鑰，**只開這些權限**：

- ✅ Margin Funding — Read & Write
- ✅ Wallets — Read
- ❌ **Withdraw — 一定要關閉**
- ❌ Orders / Trading — 不需要

這樣即使金鑰外洩，對方也無法把幣提走。

## 二、設定環境變數

在 Vercel → Settings → Environment Variables 新增：

### 必要

| 變數 | 說明 |
| --- | --- |
| `FUNDING_BOT_ACCOUNTS` | 要操作的帳戶編號，逗號分隔。單帳戶填 `1`，兩個帳戶填 `1,2`（預設 `1`） |
| `FUNDING_BOT_ACCOUNT1_KEY` | 帳戶 1 的專用金鑰 |
| `FUNDING_BOT_ACCOUNT1_SECRET` | 帳戶 1 的 secret |
| `FUNDING_BOT_ACCOUNT2_KEY` | 帳戶 2 的專用金鑰（只有一個帳戶就不用設） |
| `FUNDING_BOT_ACCOUNT2_SECRET` | 帳戶 2 的 secret |
| `CRON_SECRET` | 端點驗證用；**未設定機器人會拒絕執行** |

金鑰查找順序（由專用到通用），第一個找得到的就會被採用：

1. `FUNDING_BOT_ACCOUNT{N}_KEY` / `_SECRET` ← **建議**，只開放貸權限
2. `FUNDING_BOT_API_KEY` / `_SECRET`（僅帳戶 1，向下相容單帳戶設定）
3. `BITFINEX_ACCOUNT{N}_KEY` / `_SECRET`（沿用每日報告的金鑰，可能是唯讀而無法下單）

帳戶名稱沿用每日報告的 `BITFINEX_ACCOUNT{N}_NAME`，未設定時顯示為「帳戶 N」。

> 兩個帳戶請務必使用**各自不同**的 API 金鑰。若偵測到重複金鑰，重複的帳戶會被自動略過，
> 以免同一把 key 被併發操作而觸發 `nonce: small`。

### 開關

| 變數 | 預設 | 說明 |
| --- | --- | --- |
| `FUNDING_BOT_ENABLED` | `false` | 設 `true` 才會執行 |
| `FUNDING_BOT_DRY_RUN` | `true` | 設 `false` 才會真的下單 |

### 策略（皆可選）

| 變數 | 預設 | 說明 |
| --- | --- | --- |
| `FUNDING_BOT_MODE` | `FRR` | `FRR`＝FRR 浮動單（建議）；`LIMIT`＝固定利率 ladder |
| `FUNDING_BOT_FRR_PERIOD` | `30` | FRR 單的天期。**不建議低於 30**，理由見下方市場實測 |
| `FUNDING_BOT_CURRENCIES` | `USD` | 逗號分隔，例如 `USD,USDT` |
| `FUNDING_BOT_MIN_RATE_APY` | `6` | 絕對下限（年化 %） |
| `FUNDING_BOT_MIN_OFFER` | `150` | 單筆最小金額。Bitfinex 規定單筆放貸最低 150 USD 等值，低於此值會被拒單，不建議調低 |
| `FUNDING_BOT_MAX_DEPLOY` | `0` | 單次最多動用金額，`0` 為不設限。**首次實單測試建議先設 `200`**，確認流程無誤後再移除 |
| `FUNDING_BOT_NOTIFY` | `changes` | `changes` / `always` / `never` |

以下只在 `FUNDING_BOT_MODE=LIMIT`（或 FRR 跌破絕對下限）時生效：

| 變數 | 預設 | 說明 |
| --- | --- | --- |
| `FUNDING_BOT_LADDER` | `80:1.0,20:1.15` | `權重:FRR倍數`，格式錯誤會回退預設 |
| `FUNDING_BOT_FRR_FLOOR_MULT` | `0.8` | 相對下限倍數 |
| `FUNDING_BOT_PERIOD_DAYS` | `2` | 平時出借天期 |
| `FUNDING_BOT_SPIKE_APY` | `15` | FRR 年化超過此值視為 spike |
| `FUNDING_BOT_SPIKE_PERIOD` | `30` | spike 時改用的天期 |
| `FUNDING_BOT_MAX_OFFERS` | `5` | 一次最多掛幾筆 |

## 三、設定外部排程

Vercel Hobby 的內建 cron 一天只會觸發一次，所以改用外部服務呼叫（一般 HTTP 呼叫不受此限）。

到 [cron-job.org](https://cron-job.org)（免費）建立工作：

- **URL**：`https://<你的網域>/api/funding-bot`
- **間隔**：每 15 分鐘
- **標頭**：`Authorization: Bearer <CRON_SECRET>`

若該服務不支援自訂標頭，可改用 `https://<你的網域>/api/funding-bot?secret=<CRON_SECRET>`
（較不建議，密鑰會出現在 URL 與日誌中）。

## 四、建議的上線步驟

1. **先 dry-run**：`FUNDING_BOT_ENABLED=true`、`FUNDING_BOT_DRY_RUN=true`
2. 手動呼叫端點一次，檢查回傳的 `planned` 報價是否合理：
   ```bash
   curl -H "Authorization: Bearer <CRON_SECRET>" https://<你的網域>/api/funding-bot
   ```
   回傳的 `accounts` 陣列每個帳戶一筆，各自包含 `currencies`。逐一確認
   `frrApy` 與 App 顯示的 FRR 相符、`deployable` 等於該帳戶的閒置資金。
3. 確認無誤後把 `FUNDING_BOT_DRY_RUN` 改成 `false`。
4. 前幾天用 `FUNDING_BOT_NOTIFY=always` 觀察每次動作，穩定後改回 `changes`。

## 為什麼用 FRR 浮動單、而且是 30 天期？（2026-12 市場實測）

FRR 單與固定利率單是**兩個互不撮合的市場**：

- Bitfinex 說明文件：固定利率單無法與 FRR 單撮合
  （[What is Margin Funding](https://support.bitfinex.com/hc/en-us/articles/214441185-What-is-Margin-Funding)）；
  FRR 掛單只與 FRR 借款需求成交（[Margin Lending](https://www.bitfinex.com/margin-lending/)）。
- 實測：掛單簿上有多筆 30～120 天期、利率僅 FRR 65%～96% 的固定利率單持續無人承接，
  同一時間 30 天期卻有大量貸款以 FRR 成交。

最近 1 萬筆 fUSD 成交（約 10 小時）依天期拆分：

| 天期 | 佔成交量 | 年化中位數 | 成交在 FRR 附近（≥97%）的比例 |
| --- | --- | --- | --- |
| 2 天 | 46% | 5.4% | 4% |
| 3～29 天 | 18% | 15.0% | 49% |
| 30 天 | 33% | 15.7%（＝FRR） | 99% |
| 120 天 | 2% | 15.7% | 84% |

因此舊版預設（2 天期、固定利率開在 1.0×／1.15× FRR）兩邊都接不到：付 FRR 的借款人要的是
30 天期 FRR 單，而 2 天期固定利率市場只願意付一半左右的價格。以 2026-08～12 的每小時成交
最高價重播舊策略，即使樂觀假設「有碰到價就成交」，也只能拿到全額 FRR 收益的 33%～47%
（12 月下旬行情飆升時除外）；1.15× 那層在 6～10 月從未有 2 天期成交碰到過。

> **更正**：舊版文件曾以單日實收低於理論值，推論有 19% 資金空轉，這是誤讀。
> 單日利息會因計息時點在理論值的 51%～134% 間擺盪；用整月資料看，當時的實收率約 99%。
> 判斷是否閒置請至少看 3 日平均，每日報告的「實收率」就是這樣計算。

### 要不要在利率高點改掛固定利率鎖利？

以 2023-03～2026-12 每小時 FRR 回測，FRR 高於 12.5% 時，未來 120 天的平均 FRR 約為當下的
88%～93%，也就是鎖利的理論上限大約比浮動多 7%～14%（相對值，換算年化約 1～2 個百分點）。
但固定利率單接不到 FRR 需求、成交慢，閒置幾天就會吃掉這個差額，因此預設不鎖利。

## 為什麼有時候完全不掛單？

Bitfinex 規定**單筆放貸最低 150 USD 等值**，因此可佈署資金低於 150 時機器人不會產生任何報價，
回傳會顯示 `可佈署資金不足或 FRR 異常，未產生報價`。這是正常行為，不是錯誤。

另外要注意：**已借出的資金（credits）在到期前無法調整**，機器人只能處理閒置資金與未成交掛單。

**自動續期（auto-renew）請保持開啟、利率設為 FRR、天期 30 天以上。** 它與機器人並不衝突：
自動續期負責讓到期資金立刻以 FRR 重新出借，機器人只負責把漏掉的閒置資金補掛上去。
（舊版文件曾建議先關閉自動續期讓機器人接管，這會讓資金在機器人未實際下單時完全閒置，請勿照做。）

## 如何確認策略有效

每日 Telegram 報告與 Dashboard 會顯示**實收率**＝實收利息 ÷（本金全額以 FRR 出借、扣 15% 手續費的應得利息）：

- 95%～105%：正常，資金全數以 FRR 借出
- 低於 85%（3 日平均）或單日利息為 0：會發出 ⚠️ 警示，通常代表有資金閒置，
  請檢查自動續期設定、機器人是否仍在 dry-run、API 金鑰權限

## 已知限制

- 已借出的資金（credits）在到期前無法調整，機器人只能處理閒置資金與未成交掛單。
- FRR 價位可能有大量資金排隊，掛出後不一定立即成交。
- FRR 是浮動利率，市場走低時收益會跟著下降。
