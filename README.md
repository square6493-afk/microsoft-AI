# ee-class AI 小幫手（v0.3　期限與公告）

國立中央大學 ee-class 的瀏覽器擴充功能（Chrome／Edge，Manifest V3）。Microsoft NCU AI Innovation Demo Day 參賽作品。

> 這是開發過程中的一個功能階段。程式於 2026/11/28 依最終版整理成 4 個階段上傳，用來呈現功能演進；各版本的實際開發日期見最終版的 CHANGELOG.md。

## 本階段功能

- **期限**：讀取 ee-class「最近事件」與各課程作業清單，依 24 小時／3 天／7 天／30 天分組，標示已交／未交，截止前發出桌面通知。
- **用 AI 找本頁期限**：在任何頁面用 AI 找出清單裡沒有的期限。
- **公告摘要**：讀取所有課程最新 10 則公告內文，AI 整理成一句話總結＋每則重點、分類與重要程度；沒有金鑰也能看公告原文。
- **AI 助教**：根據目前頁面內容回答問題、整理重點、出練習題。
- **設定頁**：示範模式、AI 服務（Azure OpenAI／Google Gemini／OpenAI）、提醒時間。

## 安裝方式

1. 下載本專案，打開 Chrome 或 Edge 的「擴充功能」頁（`chrome://extensions` 或 `edge://extensions`）。
2. 開啟右上角「開發人員模式」，按「載入未封裝項目」，選擇本專案資料夾。
3. 打開 https://ncueeclass.ncu.edu.tw 並登入，點右側的「小幫手」標籤。
4. 到「設定」填入 AI 金鑰（Google Gemini 或 Azure OpenAI），或開啟示範模式。
