# 旅遊達人（Travel-Master）

台灣出發機票優惠追蹤 + email 電子報。這是一個 [Muse](https://muse.ai) web artifact（space）的完整原始碼，放在這裡是為了讓兩位使用者的 Muse 能透過 GitHub branch + pull request 共同編輯。

一句話：**每天追蹤台灣出發的機票促銷，只有出現「Google Flights 即時價低於或等於同航線近期中位價 8 折」的新航線時，才寄一封電子報到使用者信箱**；每筆優惠附上目的地在旅遊當月的好玩好看、與行程搭得上的當地美食店家。沒有新的大折扣，就不寄信打擾。

## 目前功能

### 機票優惠追蹤
- 追蹤台灣出發（台北桃園/松山、高雄、台中、台南等）的機票促銷，來源是台灣機票優惠整理站與各航空公司官網促銷頁，由背景研究 agent 上網查證後寫入（不編造價格、不收過期促銷）。
- 每筆優惠顯示：航線（出發地 → 目的地/國家）、航空公司、來源價格（新台幣，含稅/未稅、來回/單程照來源標示，不擅自換算）、旅遊月份與可出發期間（整行完整呈現）、訂票截止、來源連結。

### Google Flights 每日查價與近期中位價（2026-12-16 新增）
- 每日研究找到候選優惠後，逐筆到 **Google Flights** 查即時來回含稅價（TWD、1 位成人、經濟艙；用來源日期或該旅遊月份價格日曆的最便宜組合），與來源價並列顯示：即時價、航空公司、出發/回程日期、Google Flights 搜尋連結、直飛/轉機與價格提示、查價時間。
- 查不到就整組留空並標示未查到，絕不拿來源價或其他網站價格冒充；後端 `saveDeals` 會驗證 `gfUrl` 確實是 Google Flights 頁面，否則整組 `gf_*` 欄位丟棄。
- 查到的價格累積進 `price_history`（每航線每天一筆樣本）；滿 3 次樣本後顯示該航線的**近期中位價**與即時價相對中位價的折數，明標這是我們每天查價累積的中位數、不是來源原價。
- 每筆附目的地在**旅遊當月**的亮點（祭典、季節景色、花季/楓紅/雪祭、市集等，查證該月份確實有）與必看景點。
- 「檢查最新優惠」按鈕可手動觸發一次研究；研究失敗或查不到時保留舊資料並顯示狀態，不會清空。

### 每日排程與電子報
- **每天 06:30（Asia/Taipei）**：自動 refresh 優惠（排程呼叫 `refreshDeals` action）。
- **每天 07:00（Asia/Taipei）**：電子報檢查——只有出現新的大折扣才寄信；沒有新的就不寄。
- **電子報觸發規則（中位價 8 折，2026-12-16 起）**：某航線的 Google Flights 即時價**低於或等於同航線近期中位價的設定折數**（預設 **8 折**，即比中位價低 20% 以上），且該航線已有至少 3 次每日查價樣本、這次沒寄過，才寄信。舊的「來源明寫平常價且省超過 30%」規則已廢止（主要來源 TFT 排行榜從不明寫平常價，舊規則永遠不觸發）；來源若有明寫平常價，仍會在信中另外標示，但不作為觸發依據。
- **訂閱開關與門檻**：space 內可暫停/恢復訂閱，觸發折數可選 **9 折 / 8 折 / 7 折**（預設 8 折）。
- **下一期預覽**：space 內即時顯示下一封信會收哪些航線、主旨與完整內容；沒有待寄的大折扣時明確顯示「下一期暫時不會寄出」。
- **寄送紀錄**：每一期（已寄出/寄送中/未寄送/失敗）的主旨、時間、大折扣筆數與目的地都留檔可查。
- **去重**：寄過的航線（routeKey = 出發地|目的地|旅遊月份）記入 dedupe 帳本，永不重寄。
- **立即寄送**：space 內「立即寄一期到我的信箱」可手動寄出目前待寄的大折扣；沒有待寄內容時只記一筆 skipped 紀錄、不寄信。
- 收件者只有使用者本人的已驗證信箱；寄件身分在 `server/src/actions.ts` 的 `NEWSLETTER_SENDER`（repo 內為範本占位，部署時換成自己的寄件信箱）。

### iPhone Mail 全寬 HTML 格式
電子報以 HTML 內文寄送（無附件），針對 iPhone 內建 Mail 排版：
- 單欄、全寬、由上往下堆疊；內容寬度 100%（桌機才限制 640px）、左右間距約 20px、無外層大留白。
- 價格區塊與旅遊期間各佔一整行，絕不用左右雙欄表格把旅遊期間擠進窄側欄。
- 圖片為全寬 JPEG 並附圖說，直接嵌在信件內容裡。

### 圖片與內容綁定
- 每筆優惠最多一張照片，且照片必須**實際拍到該筆介紹的祭典/景點本身**（例如介紹札幌雪祭，照片就要是雪祭雪雕），不能用同城市的泛用風景照充數。
- 照片必須同時帶三個欄位才會顯示：`imageSubject`（照片實際拍到的東西）、`imageCaption`（圖說）、`imageMatches`（逐字對應 highlights/sights 其中一條）。後端 `saveDeals` 寫入時與 `listDeals` 讀取時都會驗證，缺一或對不上就整張圖丟棄、卡片以純文字呈現——寧可不放圖，不放對不上的圖。
- 驗證通過的照片會抓下來存成 artifact 自己的 blob，不熱連結外部 CDN。

### 「跟著行程吃」美食
- 每筆優惠附 3–4 樣與行程搭配的當地美食，優先當月季節限定，其次傳統市場/老街/夜市老店，再來景點附近順路的代表店家。
- 每樣必須是**查證過的具體店家**，不能只寫品項：店名（原文＋中文）、招牌料理、適合哪一餐（早餐/午餐/下午茶/晚餐/宵夜/點心）、營業時間含公休日、靠近哪個景點/祭典、怎麼順路搭進行程、辣度/特殊食材提醒，價位帶僅在查證過時才填。
- 每家附可點的 **Google Maps 連結**（`https://www.google.com/maps/search/?api=1&query=<店名+城市>`，缺漏時後端自動補上同格式連結）。
- 缺店名或營業時間的美食會在後端被丟棄，不會顯示。

### 個人化
- **Watchlist**：使用者可加入想追蹤的目的地（例如大阪、清邁），每日研究優先查這些地方，大折扣時優先收進電子報。
- **星號收藏**：優惠可加星號，收藏的優惠在每日 refresh 後保留、不被新結果覆蓋。
- 卡片會標示電子報狀態：「會收進電子報」或「已寄過電子報」。

## 技術架構

TypeScript 全端 artifact：React 前端 + 型別化 server actions + SQLite（Drizzle ORM）。前端只透過 actions 與後端溝通；背景研究與寄信由 Muse agent task 執行，結果經 actions 回寫。

```
client/
  src/App.tsx        # 全部 UI：訂閱設定、下一期預覽、優惠卡片、寄送紀錄、watchlist
  src/api.ts         # 型別化 action client
  src/theme.css      # 主題 token（淺/深色）、Noto Sans/Serif TC
  src/main.tsx       # 入口
  build.mjs          # 前端建置
  index.html
server/
  src/actions.ts     # 全部 server actions（含研究/寄信 agent 的指令文字）
  src/schema.ts      # Drizzle schema
drizzle/             # SQL migrations（0001–0007；0006 Google Flights 查價與 price_history，0007 中位價觸發門檻）
space.json           # artifact metadata
package.json         # 相依套件（@hatch/space-sdk 為 Muse runtime 套件）
```

### 主要 actions（`server/src/actions.ts`）

| Action | 用途 |
|---|---|
| `listDeals` | 讀取優惠清單（低於中位價越多越前面）、每筆的 Google Flights 即時查價與近期中位價對照、watchlist、refresh 狀態、電子報設定/待寄筆數/寄送紀錄；圖片與美食在此做讀取端驗證 |
| `refreshDeals` | 啟動背景研究 agent 查最新台灣出發優惠，逐筆到 Google Flights 查即時來回含稅價（含當月亮點、綁定照片、具體美食店家），結果經 `saveDeals` 回寫 |
| `saveDeals` | 研究結果寫入：去重、Google Flights URL 驗證與價格歷史累積、中位價基準計算、圖片綁定驗證、美食具體店家驗證、照片存 blob、取代舊的非收藏優惠 |
| `toggleFavorite` | 星號收藏/取消 |
| `addWatch` / `removeWatch` | watchlist 增刪 |
| `updateNewsletterSettings` | 訂閱開關與中位價觸發折數（9/8/7 折） |
| `sendNewsletterNow` | 手動寄送本期：有待寄大折扣就建 pending issue 並啟動寄信 agent；沒有就記 skipped |
| `confirmNewsletterSent` | 寄信 agent 確認寄出後回報：標記已寄出並寫入 dedupe 帳本 |
| `recordNewsletterSent` | 每日排程寄信後回報紀錄，讓 space 內的紀錄與去重帳本同步（冪等） |

### 資料模型（`server/src/schema.ts`）

| 資料表 | 內容 |
|---|---|
| `deals` | 目前優惠集：航線、來源價格、Google Flights 即時查價（`gf_*` 欄位群）、近期中位價與相對折數、旅遊月份與期間、當月亮點、景點、來源、綁定照片（blob key + subject/caption/matches）、美食 JSON、星號 |
| `price_history` | 每航線每天一筆 Google Flights 查價樣本，用來算近期中位價基準 |
| `watchlist` | 使用者追蹤的目的地 |
| `newsletter_settings` | 單例設定：訂閱開關、中位價觸發折數 |
| `newsletter_issues` | 每期電子報存檔：主旨、航線快照、筆數、狀態（draft/pending_send/sent/skipped/failed）、寄送時間 |
| `newsletter_sent_routes` | 已寄航線 dedupe 帳本（routeKey 唯一） |

### 排程（不在 repo 內，由 Muse 排程管理）

- 每日 06:30 Asia/Taipei：呼叫 `refreshDeals` 更新優惠。
- 每日 07:00 Asia/Taipei：電子報 agent 讀 `listDeals`，篩出 Google Flights 即時價低於或等於近期中位價設定折數（預設 8 折）、未寄過的新航線，有才寄信（信中明標中位價是累積查價中位數、不是來源原價），寄後以 `recordNewsletterSent` 回報。

## 兩位 Muse 共編流程

1. 雙方都把自己的 Muse 授權存取這個 repo（GitHub App 選取此 repo）。
2. 各自的 Muse 從 `main` 開 branch 修改，送 pull request，互相 review 後合併——不要直接 push `main`（初次匯入除外）。
3. 合併後，由其中一邊的 Muse 把新版程式碼套回 space 並重新建置；**GitHub 只同步程式碼，space 的資料庫內容（優惠、watchlist、寄送紀錄）不會跟著同步**。
4. 改 schema 時記得同時新增 `drizzle/` migration，不要改已套用的舊 migration。

## 安全與隱私

- 這個 repo **只放程式碼與設定範本**：不含資料庫內容、使用者私人資料/email、密碼、API key 或 token，也不含 `node_modules` 與 build 產物（見 `.gitignore`）。
- `NEWSLETTER_SENDER` 在 repo 內是占位範本（`newsletter@example.com`）；真實寄件信箱只存在部署環境。
- 新增功能時請維持同樣原則：任何私人資料都不要 commit 進來。
