// options.js — 設定頁：模式、AI 服務、公告、下載、行事曆、提醒。
// 設定存在 chrome.storage.local 的 settings，金鑰只留在使用者自己的瀏覽器。
"use strict";
// 對應設定頁上同名 id 的輸入欄位
const FIELDS = ["slidesAs", "calendarApp", "provider", "endpoint", "deployment", "apiVersion", "model", "geminiModel", "apiKey", "remindHours"];
const DEFAULTS = {
  demoMode: false,
  provider: "azure",
  endpoint: "",
  apiKey: "",
  deployment: "",
  apiVersion: "2024-10-21",
  model: "gpt-4o-mini",
  geminiModel: "gemini-3.6-flash",
  remindHours: 24,
  autoFile: true,
  slidesAs: "pdf",
  calendarApp: "outlook",
};
const $ = (id) => document.getElementById(id);

// 依選擇的 AI 服務，顯示對應的欄位
function syncVisibility() {
  const pv = $("provider").value;
  $("geminiFields").classList.toggle("hidden", pv !== "gemini");
  $("azureFields").classList.toggle("hidden", pv !== "azure");
  $("openaiFields").classList.toggle("hidden", pv !== "openai");
  $("keyLabel").textContent = pv === "gemini" ? "Gemini API 金鑰" : pv === "azure" ? "Azure 金鑰" : "OpenAI API 金鑰";
  $("aiCard").style.opacity = $("demoMode").checked ? 0.55 : 1;
}

function msg(text, ok) {
  $("msg").textContent = text;
  $("msg").className = ok ? "ok" : "bad";
}

async function load() {
  const { settings = {} } = await chrome.storage.local.get("settings");
  const s = { ...DEFAULTS, ...settings };
  $("demoMode").checked = s.demoMode;
  $("autoFile").checked = s.autoFile !== false;
  $("autoBulletins").checked = s.autoBulletins !== false;
  FIELDS.forEach((f) => ($(f).value = s[f]));
  if (s.provider === "github") $("provider").value = "gemini";
  if (!$("geminiModel").value) $("geminiModel").value = DEFAULTS.geminiModel;
  syncVisibility();
}

// 讀取畫面上的值並儲存
async function save() {
  const s = { demoMode: $("demoMode").checked, autoFile: $("autoFile").checked, autoBulletins: $("autoBulletins").checked };
  FIELDS.forEach((f) => (s[f] = $(f).value.trim()));
  s.remindHours = Math.min(168, Math.max(1, parseInt(s.remindHours, 10) || 24));
  await chrome.storage.local.set({ settings: s });
  msg("✓ 已儲存", true);
}

// 先儲存，再請背景服務送一則簡短訊息給 AI，確認設定可用
async function test() {
  await save();
  msg("測試中…", true);
  chrome.runtime.sendMessage(
    { type: "ai", task: "chat", payload: { title: "連線測試", url: "", text: "（無）", history: [{ role: "user", content: "請只回覆：連線成功" }] } },
    (res) => {
      if (res && res.ok) msg("✓ AI 回覆：" + String(res.result).slice(0, 60), true);
      else msg("✗ " + ((res && res.error) || "失敗"), false);
      $("msg").style.wordBreak = "break-all";
    }
  );
}

$("provider").addEventListener("change", syncVisibility);
$("demoMode").addEventListener("change", syncVisibility);
$("save").addEventListener("click", save);
$("test").addEventListener("click", test);
$("ver").textContent = "v" + chrome.runtime.getManifest().version;
load();
