# 機票最低價追蹤

每 20 分鐘自動檢查多條航線的機票價格，出現歷史新低（或低於目標價）時用 ntfy 推播到手機。

- 第一層：Aviasales 價格資料（Travelpayouts API）掃描未來幾個月每一天的最低價
- 第二層：Google Flights 即時價（SerpApi）確認最便宜的日期
- 資料存在 Netlify Blobs，排程函式 `netlify/functions/check.mjs` 每小時執行

## 需要的環境變數（Netlify → Project configuration → Environment variables）

| 名稱 | 說明 |
|---|---|
| `TRAVELPAYOUTS_TOKEN` | Travelpayouts / Aviasales API token |
| `SERPAPI_KEY` | SerpApi API key |
| `NTFY_TOPIC` | ntfy 推播頻道名稱 |
| `APP_KEY` | 選填：網站沒有開團隊登入保護時，用這組密鑰進入 |
| `TP_MARKETS` | 選填：Aviasales 資料市場，預設 `ru,us` |

## 測試

`node test/sim.mjs`
