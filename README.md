# ee-class AI 小幫手

國立中央大學 ee-class 的 Chrome／Edge 瀏覽器擴充功能。把分散在各門課的作業期限、公告、教材整理到同一個側欄，並用 AI 摘要公告、找出公告裡的考試與截止日期、協助整理教材檔名。

> Microsoft NCU AI Innovation Demo Day 參賽作品

![期限分頁](docs/screenshot-deadlines.png)

---

## 專題簡介

ee-class 的資訊分散在每門課底下：作業要一門一門點進去看、公告常常改考試時間或延期卻很容易漏看、教材下載下來檔名是 `Chap001 (3).pdf`，期末整理時找不到。

本專題在 ee-class 頁面右側加上一個「小幫手」側欄，使用學生自己已登入的身分讀取頁面（不需要也不儲存帳號密碼），把資料整理後呈現：

- **不用 AI 也能做好的事**：期限彙整、繳交狀態、教材自動命名與分類、PDF 講義拆頁，全部在瀏覽器裡完成。
- **交給 AI 的事**：讀公告內文判斷重要程度、整理「學生要做的事」、把公告中的考試異動與延期轉成行事曆事件、回答目前頁面的問題。

## 主要功能

### 1. 期限
- 整合三個來源：ee-class「最近事件」、各課「作業清單」、各課「行事曆」，自動去除重複。
- 顯示繳交狀態（已交／未交），依「24 小時內、3 天內、7 天內、30 天內」分組，30 天以後的先收起來。
- 每一項可「加到 Google 日曆」或「加到 Outlook」；「全部加到行事曆」可一次匯出 `.ics` 檔。
- 截止前（預設 24 小時）跳出桌面通知。

### 2. 公告（AI）
- 打開小幫手時自動用 AI 整理最新 10 則公告：一句話總結、分類（考試、作業、停課調課、成績、活動）、重要程度、要做的事。沒有新公告時沿用上次結果，不重複使用 AI。
- **公告日期轉行事曆**：AI 找出公告中提到的考試、截止、停課、活動日期，顯示在摘要上並自動加進「期限」分頁。
- **本課公告依單元排列**：辨識「第十章」「CH14」「Chapter 3」「第 5 週」等寫法，把整門課的公告依單元分組，並列出每則公告的附件（不需要 AI）。

![公告摘要與日期](docs/screenshot-bulletins.png)

### 3. 教材下載
- 來源：最新教材、目前頁面、本課公告附件，或「整門課下載」一次收集教材＋公告附件。
- **智慧命名**：`日期_章節_主題`，例如 `20250519_Ch14_投影片.pdf`；也可用 AI 命名。
- **自動分資料夾**：`下載/ee-class/學年-學期_課號_課名/第08章/…`，例如 `113-2_MT1032A_會計學/第14章/`。
- **簡報轉 PDF**：.ppt／.pptx 教材下載時自動存成 PDF（一頁一張投影片），不用安裝 PowerPoint 也能看，設定頁可改回原檔。
- **PDF 講義拆頁**：偵測一頁 4 張（2×2）或 6 張（3×2）的講義，下載時自動拆成一張一頁（向量裁切，畫質不變）。
- 在 ee-class 網頁上**自己點下載**的檔案，也會自動存到對應的課程資料夾。

![教材下載](docs/screenshot-materials.png)

### 4. AI 助教
- 根據目前看的頁面回答問題、整理重點、出練習題（不直接代寫作業）。

### 5. 課程模式
- 在某門課的頁面打開小幫手時，期限、公告、教材都只顯示這門課；可切換「看全部課程」。

## 使用技術

| 類別 | 技術 |
|---|---|
| 平台 | Chrome Extension **Manifest V3**（Chrome、Microsoft Edge 皆可使用） |
| 語言 | JavaScript（原生，無框架、無建置步驟）、HTML、CSS |
| 介面 | Shadow DOM 側欄，避免與 ee-class 樣式互相干擾 |
| 瀏覽器 API | `chrome.storage`（設定與快取）、`chrome.downloads`（命名與分資料夾）、`chrome.alarms`＋`chrome.notifications`（到期提醒）、`chrome.scripting`（需要時才載入 PDF 工具） |
| AI | Azure OpenAI（Microsoft）或 Google Gemini（OpenAI 相容 API），回傳 JSON 結構化結果 |
| PDF | [pdf.js](https://github.com/mozilla/pdf.js)（偵測講義版面）、[pdf-lib](https://github.com/Hopding/pdf-lib)（裁切頁面） |
| 行事曆 | iCalendar（`.ics`）、Google 日曆／Outlook 網頁版新增事件連結 |
| 開發工具 | GitHub Copilot、Claude |

### 程式架構

| 檔案 | 說明 |
|---|---|
| `manifest.json` | 擴充功能設定：權限、內容腳本、背景服務 |
| `content.js` | 側欄介面與四個分頁（期限、公告、教材、AI 助教）、課程模式 |
| `parser.js` | 解析 ee-class 頁面：課程、作業、公告、附件、教材、單元辨識、智慧命名、`.ics` 產生 |
| `background.js` | 呼叫 AI 服務、下載改名與分資料夾、到期提醒、示範資料 |
| `autofile.js` | 監聽使用者自己點的下載連結（含公告彈出視窗），交給背景存到課程資料夾 |
| `split.js` | PDF 講義版面偵測與拆頁 |
| `options.html`／`options.js` | 設定頁 |
| `lib/` | 第三方函式庫（pdf.js、pdf-lib） |

資料流程：

```
ee-class 頁面（使用者已登入）
   │  content.js / parser.js 讀取：最近事件、作業清單、行事曆、公告、教材
   ▼
整理、去重複、依課程與單元分組 ──► 側欄顯示
   │                                  │
   │ 公告內文                          │ 下載
   ▼                                  ▼
background.js ──► AI（Azure OpenAI / Gemini）   chrome.downloads ──► 下載/ee-class/課程/單元/
   │  JSON：摘要、重要程度、日期
   ▼
期限分頁、行事曆（Google / Outlook / .ics）
```

## 安裝與執行

1. 下載本專案：按右上角綠色 **Code** →「Download ZIP」，解壓縮。
2. Chrome 打開 `chrome://extensions`（Edge 打開 `edge://extensions`）。
3. 開啟右上角「**開發人員模式**」。
4. 按「**載入未封裝項目**」，選擇解壓縮後**含有 `manifest.json` 的資料夾**。
5. 安裝後會自動打開設定頁：
   - **想先看效果**：勾選「示範模式」，使用假資料，不需要任何金鑰。
   - **正式使用**：在「AI 服務設定」選擇 Azure OpenAI（填端點、部署名稱、金鑰）或 Google Gemini（到 [Google AI Studio](https://aistudio.google.com/apikey) 建立金鑰後貼上），按「測試 AI 連線」。
   - 期限、教材下載、依單元排列**不需要 AI 金鑰**即可使用。
6. 登入 [ncueeclass.ncu.edu.tw](https://ncueeclass.ncu.edu.tw/dashboard)，點畫面右側的「**小幫手**」標籤。

> 更新版本時：覆蓋資料夾 → 在 `chrome://extensions` 按擴充功能上的 ↻ 重新載入 → 回到 ee-class 按 F5。側欄標題旁會顯示版本號。

## 操作流程

1. **看期限**：打開小幫手預設在「期限」分頁 → 依急迫程度查看 → 點「加到 Google 日曆」並在 Google 日曆按「儲存」，或按「全部加到行事曆」匯入 `.ics`。
2. **看公告**：打開小幫手時 AI 已在背景整理 → 切到「公告」看總結與重要公告 → 有日期的公告可直接加到行事曆，也會出現在「期限」分頁。
3. **按單元整理**：進入某門課 → 「公告」分頁按「本課公告依單元排列」→ 依章節查看公告與附件，按「下載」。
4. **下載教材**：進入某門課 → 「教材」分頁自動列出這門課的教材與公告附件 → 勾選後按「下載所選」→ 檔案自動命名、拆頁、存到課程與單元資料夾 → 按「打開資料夾」查看。
5. **問問題**：在任一頁面打開「AI 助教」→ 點「整理這頁的重點」或自行輸入問題。

## 隱私與安全

- 只在 `ncueeclass.ncu.edu.tw` 上運作，使用使用者已登入的身分，**不讀取、不儲存帳號密碼**。
- 只讀取頁面，不會代替使用者繳交、修改任何 ee-class 資料。
- 讀取多門課時每次間隔 0.15～0.3 秒，避免造成學校伺服器負擔。
- AI 金鑰只存在使用者自己的瀏覽器（`chrome.storage.local`）。只有在整理公告、AI 助教、AI 命名時，才會把相關文字送到使用者自己設定的 AI 服務。
- Google Gemini 免費版可能會使用送出的內容改進其服務；若有疑慮請改用 Azure OpenAI。

## 已知限制與未來改進

- ee-class 改版時，`parser.js` 可能需要調整。
- 行事曆目前需要使用者在 Google／Outlook 按「儲存」或手動匯入；未來可透過帳號授權自動寫入並同步期限變動。
- 「單元複習包」：AI 讀一整章的投影片與公告，產生重點整理與練習題。
- 講義拆頁目前依「左上→右上→左下→右下」順序；可增加「先左欄再右欄」選項。
- 上架 Microsoft Edge 擴充功能商店，方便全校同學安裝。

## 組員分工

| 組員 | GitHub 帳號 | 負責內容 |
|---|---|---|
| （姓名） | （帳號） | （例：頁面解析、側欄介面） |
| （姓名） | （帳號） |  |
| （姓名） | （帳號） |  |

## 開發紀錄

各版本的變更見 [CHANGELOG.md](CHANGELOG.md)。

## 第三方授權

- pdf.js — Apache License 2.0，© Mozilla Foundation
- pdf-lib — MIT License，© Andrew Dillon

詳見 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
