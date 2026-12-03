# ViuTV 外購劇 PWA

GitHub Actions 定時用 Playwright 爬 ViuTV(頁面由 JS 渲染,純 fetch 抓不到)→ 存成 `docs/data/dramas.json` → GitHub Pages 提供 PWA;有新劇時用 Web Push 通知。

## 部署
1. 建立 repo,推上全部檔案。
2. **Settings → Pages**:Source 選 `main` / `/docs`。
3. **Settings → Actions → General → Workflow permissions** 選 *Read and write*。
4. **Settings → Secrets and variables → Actions**
   - Secret `VAPID_PRIVATE_KEY`
   - Variable `VAPID_PUBLIC_KEY`
   - Variable `VAPID_SUBJECT`(例 `mailto:you@example.com`)
5. Actions 分頁手動執行 **Scrape ViuTV encore**(首次只建立基準資料,不推播)。
6. 手機/電腦開 Pages 網址 →(iOS 先加入主畫面)→ 按「開啟通知」→ 複製 JSON → 存成 Secret `PUSH_SUBSCRIPTIONS`。
   多裝置用陣列:`[ {...}, {...} ]`。

## 更換 VAPID
`npx web-push generate-vapid-keys`,並同步改 `docs/app.js` 的 `VAPID_PUBLIC_KEY`、Variable、Secret;所有裝置需重新訂閱。

## 若爬蟲失效
Actions 失敗時會上傳 `debug/`(截圖+HTML),據此調整 `scraper/scrape.mjs` 的擷取邏輯。
