# ee-class AI 小幫手（v0.12.5　行事曆）

國立中央大學 ee-class 的瀏覽器擴充功能（Chrome／Edge，Manifest V3）。Microsoft NCU AI Innovation Demo Day 參賽作品。

> 這是開發過程中的一個功能階段。程式於 2026/11/28 依最終版整理成 4 個階段上傳，用來呈現功能演進；各版本的實際開發日期見最終版的 CHANGELOG.md。

## 本階段功能

在上一階段之外新增：

- **讀取課程行事曆**：老師在各課程行事曆加的考試、報告、活動，一起列在期限分頁。
- **加到行事曆**：每個期限都能一鍵加到 Outlook 或 Google 日曆（設定頁選擇）。
- **全部加到行事曆**：匯出 `.ics` 檔，並說明匯入步驟。

## 安裝方式

1. 下載本專案，打開 Chrome 或 Edge 的「擴充功能」頁（`chrome://extensions` 或 `edge://extensions`）。
2. 開啟右上角「開發人員模式」，按「載入未封裝項目」，選擇本專案資料夾。
3. 打開 https://ncueeclass.ncu.edu.tw 並登入，點右側的「小幫手」標籤。
4. 到「設定」填入 AI 金鑰（Google Gemini 或 Azure OpenAI），或開啟示範模式。
