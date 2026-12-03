// background.js — 擴充功能的背景服務（Service Worker）。
//   • 呼叫 AI 服務（Azure OpenAI／Google Gemini／OpenAI，皆為 OpenAI 相容的 chat/completions）
//   • 下載改名：插件發起的下載套用智慧命名；使用者自己點的 ee-class 下載存到課程資料夾
//   • 到期提醒（chrome.alarms 每 30 分鐘檢查一次）
//   • 打開逐字稿頁（transcript.html，用 Gemini 把影音檔轉成逐字稿）
//   • 示範模式的假資料（不需要金鑰，方便簡報展示）
"use strict";

const EECLASS = "https://ncueeclass.ncu.edu.tw";
const DEFAULTS = {
  demoMode: false,
  provider: "azure", // azure | gemini | openai
  endpoint: "",
  apiKey: "",
  deployment: "",
  apiVersion: "2024-10-21",
  model: "gpt-4o-mini",
  geminiModel: "gemini-3.6-flash",
  remindHours: 24,
  autoFile: true,
  slidesAs: "pdf", // 簡報教材存成 PDF 或原檔
  calendarApp: "outlook",
};

async function getSettings() {
  const s = await chrome.storage.local.get("settings");
  return { ...DEFAULTS, ...(s.settings || {}) };
}

// ---------- 安裝與圖示點擊 ----------
chrome.runtime.onInstalled.addListener(async (details) => {
  chrome.alarms.create("eeai-check", { periodInMinutes: 30 });
  if (details.reason === "install") {
    await chrome.storage.local.set({ settings: DEFAULTS });
    chrome.runtime.openOptionsPage();
  }
  if (details.reason === "update") {
    // 舊版預設開著示範模式、也可能留下空的快取：更新時關掉示範模式並清快取
    const { settings = {} } = await chrome.storage.local.get("settings");
    if (/^0\.[12]\./.test(details.previousVersion || "")) settings.demoMode = false;
    if (settings.provider === "github") {
      settings.provider = "gemini"; // GitHub Models 已於 2026/7/30 停止服務
      settings.apiKey = "";
    }
    await chrome.storage.local.set({ settings: { ...DEFAULTS, ...settings } });
    await chrome.storage.local.remove(["deadlines", "deadlinesAt"]);
  }
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("eeai-check", { periodInMinutes: 30 });
});

chrome.action.onClicked.addListener(async (tab) => {
  if (tab.url && tab.url.startsWith(EECLASS)) {
    chrome.tabs.sendMessage(tab.id, { type: "toggle" }).catch(() => {});
  } else {
    chrome.tabs.create({ url: EECLASS + "/dashboard" });
  }
});

// ---------- AI 呼叫 ----------
const PROMPTS = {
  bulletins: (p) => [
    {
      role: "system",
      content:
        "你是國立中央大學學生的課程小助理。使用者會給你 ee-class 某個頁面的文字內容，請找出其中所有「公告」，並用繁體中文整理。" +
        "只能根據提供的內容回答，不要編造。回傳 JSON，格式：" +
        '{"overall":"一句話總結這頁最需要注意的事","items":[{"title":"公告標題","course":"課程名稱(若有)","date":"公告日期(若有)","summary":"40字內重點","tag":"考試|作業|停課調課|成績|活動|其他","importance":"high|medium|low","action":"學生需要做的事，沒有就空字串",' +
        '"event":{"what":"要記在行事曆上的事，15字內","when":"YYYY-MM-DD HH:mm 或 YYYY-MM-DD","kind":"考試|截止|停課|活動"}}]}' +
        "。importance 判斷：影響考試、成績、期限、停課的為 high。若頁面沒有公告，items 回傳空陣列並在 overall 說明。" +
        `event 規則：只有公告明確提到某個將要發生的日期（考試、繳交截止、停課、補課、活動）才填，否則 event 填 null。今天是 ${new Date().toLocaleDateString("sv-SE")}；` +
        "公告只寫月日時，用最接近公告日期之後的那一年。只寫日期沒寫時間就只填日期。不要推測或編造日期。",
    },
    { role: "user", content: `頁面標題：${p.title}\n網址：${p.url}\n\n頁面內容：\n${p.text}` },
  ],
  extractDeadlines: (p) => [
    {
      role: "system",
      content:
        "你是課程助理。從使用者提供的 ee-class 頁面文字中，找出所有有截止時間的作業、測驗、問卷或報告。只能根據內容，不要編造。" +
        `今天是 ${new Date().toLocaleDateString("zh-TW")}。回傳 JSON：` +
        '{"items":[{"course":"課程名稱","title":"項目名稱","type":"作業|測驗|問卷|報告","deadline":"YYYY-MM-DD HH:mm","status":"todo|done|unknown"}]}' +
        "。沒有寫時間的截止日請填 23:59。找不到就回傳空陣列。",
    },
    { role: "user", content: `頁面標題：${p.title}\n\n頁面內容：\n${p.text}` },
  ],
  nameFiles: (p) => [
    {
      role: "system",
      content:
        "你是幫大學生整理課程教材檔名的助手。根據每個教材的課程、標題、日期，產生清楚好找的檔名（不含副檔名）。規則：" +
        "1) 格式「YYYYMMDD_週次或章節_主題」，沒有日期或週次就省略該段；週次用 W05、章節用 Ch03、講次用 L02。" +
        "2) 主題用繁體中文或原文關鍵字，去掉「上傳」「教材」「檔案」「附件」等贅字，15 字以內。" +
        "3) 不可含有 \\ / : * ? \" < > | 字元。只能根據提供的資訊，不要編造內容。" +
        '回傳 JSON：{"names":["檔名1","檔名2",...]}，順序與輸入相同。',
    },
    { role: "user", content: JSON.stringify(p.items) },
  ],
  chat: (p) => [
    {
      role: "system",
      content:
        "你是國立中央大學學生的 AI 助教，協助學生理解 ee-class 上的課程內容。請用繁體中文、條列清楚、簡潔地回答。" +
        "優先根據下方「目前頁面內容」回答；頁面沒有提到的資訊要明確說「頁面上沒有提到」，再視情況補充一般知識並標註。" +
        "不要替學生直接完成要繳交的作業，可以提供觀念說明、解題方向與練習題。\n\n" +
        (p.images && p.images.length
          ? `這一頁是上課簡報，學生正一張一張閱讀，投影片圖片附在下一則訊息。請根據投影片內容、用學生聽得懂的白話回答，引用時註明「第 N 張」。\n\n【目前頁面】${p.title}`
          : `【目前頁面】${p.title}\n${p.text}`),
    },
    ...(p.images && p.images.length
      ? [{ role: "user", content: [{ type: "text", text: p.imageNote || `以下是「${p.title}」的 ${p.images.length} 張投影片。` },
          ...p.images.map((u) => ({ type: "image_url", image_url: { url: u } }))] }]
      : []),
    ...p.history,
  ],
};

async function post(url, headers, body) {
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), cache: "no-store" });
  const raw = await res.text();
  let data = {};
  try {
    data = JSON.parse(raw);
  } catch (e) {
    data = {};
  }
  return { res, raw, data };
}

async function callAI(task, payload) {
  const s = await getSettings();
  if (s.demoMode) return demoAI(task, payload);
  if (!s.apiKey) throw new Error("尚未設定 API 金鑰。請到「設定」填寫，或開啟示範模式。");

  const messages = PROMPTS[task](payload);
  const wantJSON = task !== "chat";
  const body = { messages };
  if (wantJSON) body.response_format = { type: "json_object" };

  let url, headers;
  if (s.provider === "gemini") {
    // Google Gemini（AI Studio 免費金鑰，OpenAI 相容格式）
    url = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
    headers = { "Content-Type": "application/json", Authorization: `Bearer ${s.apiKey.trim()}` };
    body.model = s.geminiModel || "gemini-3.6-flash";
    body.reasoning_effort = "low";
    delete body.response_format; // 由提示詞要求 JSON，回傳後再解析
  } else if (s.provider === "azure") {
    if (!s.endpoint || !s.deployment) throw new Error("請在設定中填寫 Azure 端點與部署名稱。");
    const ep = s.endpoint.replace(/\/+$/, "");
    url = `${ep}/openai/deployments/${encodeURIComponent(s.deployment)}/chat/completions?api-version=${encodeURIComponent(
      s.apiVersion
    )}`;
    headers = { "Content-Type": "application/json", "api-key": s.apiKey };
  } else {
    url = "https://api.openai.com/v1/chat/completions";
    headers = { "Content-Type": "application/json", Authorization: `Bearer ${s.apiKey}` };
    body.model = s.model;
  }

  let { res, raw, data } = await post(url, headers, body);
  const snippet = raw.replace(/\s+/g, " ").slice(0, 300) || "（空白）";
  if (!res.ok) {
    let msg = (data.error && (data.error.message || data.error.code)) || data.message || res.statusText;
    if (res.status === 401 || res.status === 403) msg += "（請確認金鑰是否正確、是否已啟用）";
    if (s.provider === "gemini" && /not found|is not supported/i.test(msg)) msg += "（請在設定頁換一個模型）";
    if (res.status === 429) msg = "使用次數暫時達到免費上限，請稍後再試。";
    throw new Error(`AI 服務回應錯誤（${res.status}）：${msg}`);
  }
  // 支援多種回傳格式：一般字串、內容陣列、舊版 text 欄位
  const choice = (data.choices && data.choices[0]) || {};
  const msgObj = choice.message || choice.delta || {};
  let content = msgObj.content;
  if (Array.isArray(content)) content = content.map((c) => (typeof c === "string" ? c : c.text || "")).join("");
  if (!content && typeof choice.text === "string") content = choice.text;
  if (!content && typeof data.output_text === "string") content = data.output_text;
  if (!content) {
    const why = msgObj.refusal
      ? `模型拒絕回答：${msgObj.refusal}`
      : choice.finish_reason
      ? `結束原因：${choice.finish_reason}`
      : "";
    const ctype = res.headers.get("content-type") || "未知";
    throw new Error(
      `AI 沒有回傳內容（HTTP ${res.status}${why ? "，" + why : ""}）。` +
        `實際網址：${res.url}${res.redirected ? "（被轉址）" : ""}；類型：${ctype}；回應內容：${snippet}`
    );
  }
  if (!wantJSON) return content;
  try {
    return JSON.parse(content);
  } catch (e) {
    const m = content.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error("AI 回傳格式無法解析。");
  }
}

// ---------- 示範模式（不需要金鑰，方便簡報展示） ----------
function demoDate(days, hm) {
  const d = new Date(Date.now() + days * 864e5);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hm}`;
}

function demoAI(task, p) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  return wait(700).then(() => {
    if (task === "bulletins") {
      return {
        overall: "本週最重要：微積分期中考改到 12/10，計概作業三延到週五，週三英文課停課。",
        items: [
          {
            title: "期中考時間異動",
            course: "微積分(一)",
            date: "2026-11-22",
            summary: "期中考由 12/3 改至 12/10 (三) 10:00，地點改為科二館 S-102。",
            tag: "考試",
            importance: "high",
            action: "更新行事曆，考試範圍為第 1–4 章。",
            event: { what: "微積分期中考", when: demoDate(13, "10:00"), kind: "考試" },
          },
          {
            title: "作業三繳交期限延後",
            course: "計算機概論",
            date: "2026-11-21",
            summary: "因系統維護，作業三期限延後至 11/28 (五) 23:59。",
            tag: "作業",
            importance: "high",
            action: "",
            event: { what: "計概作業三截止", when: demoDate(3, "23:59"), kind: "截止" },
          },
          {
            title: "11/26 停課通知",
            course: "大一英文",
            date: "2026-11-20",
            summary: "老師出席研討會，11/26 停課一次，補課時間另行公告。",
            tag: "停課調課",
            importance: "medium",
            action: "",
          },
          {
            title: "期中成績已公布",
            course: "經濟學原理",
            date: "2026-11-18",
            summary: "期中考成績已上傳至成績頁面，有疑問請於一週內找助教。",
            tag: "成績",
            importance: "medium",
            action: "11/25 前確認成績。",
          },
          {
            title: "校園 AI 講座宣傳",
            course: "通識：AI 與社會",
            date: "2026-11-17",
            summary: "12/2 中午有 Microsoft AI 講座，參加可抵一次出席。",
            tag: "活動",
            importance: "low",
            action: "",
          },
        ],
      };
    }
    if (task === "nameFiles") {
      return { names: p.items.map((x) => (x.suggest || x.title) + "（AI）") };
    }
    if (task === "extractDeadlines") {
      const d = new Date(Date.now() + 5 * 864e5);
      const pad = (n) => String(n).padStart(2, "0");
      return {
        items: [
          {
            course: p.title || "本頁課程",
            title: "（AI 從頁面找到）期末報告題目提交",
            type: "報告",
            deadline: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} 23:59`,
            status: "todo",
          },
        ],
      };
    }
    // chat
    const q = (p.history[p.history.length - 1] || {}).content || "";
    if (/練習題|題目|考/.test(q)) {
      return "以下是根據本頁內容整理的 3 題練習題（示範模式）：\n\n1. 請說明極限的 ε-δ 定義，並舉一個例子。\n2. 求 lim(x→0) sin(3x)/x。\n3. 判斷 f(x)=|x| 在 x=0 是否可微，並說明原因。\n\n需要我附上解題提示嗎？";
    }
    if (/交|期限|作業/.test(q)) {
      return "這一頁提到需要注意的期限（示範模式）：\n\n• 作業三：11/28 (五) 23:59 截止\n• 期中考：12/10 (三) 10:00，範圍第 1–4 章\n\n建議先把作業三排進這週的行程。";
    }
    return "這頁重點整理（示範模式）：\n\n• 本週進度：第 4 章 導數的應用\n• 作業三期限延到 11/28 (五) 23:59\n• 期中考改到 12/10，範圍第 1–4 章\n\n💡 設定 API 金鑰後，我就會根據你目前看的頁面真正回答。";
  });
}

// ---------- 訊息處理 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "ai") {
    callAI(msg.task, msg.payload)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true; // 非同步回應
  }
  if (msg.type === "autofilePending") {
    autoMap.set(msg.url, { folder: "", waiters: [], t: Date.now() });
    return;
  }
  if (msg.type === "autofile" || msg.type === "autofileCancel") {
    const e = autoMap.get(msg.url) || { waiters: [] };
    e.folder = msg.type === "autofile" ? msg.folder : "";
    e.cancelled = msg.type === "autofileCancel";
    e.done = true;
    autoMap.set(msg.url, e);
    e.waiters.splice(0).forEach((fn) => fn());
    return;
  }
  if (msg.type === "openFolder") {
    // 打開最近一個 ee-class 下載檔所在的資料夾（並選取該檔）；還沒下載過就打開「下載」資料夾
    chrome.downloads
      .search({ filenameRegex: "ee-class", orderBy: ["-startTime"], limit: 20 })
      .then((list) => {
        const d = list.find((x) => x.state === "complete" && x.exists !== false);
        if (d) chrome.downloads.show(d.id);
        else chrome.downloads.showDefaultFolder();
        sendResponse({ ok: true, found: !!d });
      })
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === "loadPdfLibs") {
    // 需要拆頁時才載入 PDF 工具（約 2MB），平常不影響 ee-class 速度
    chrome.scripting
      .executeScript({
        target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] },
        files: ["lib/pdf.worker.min.js", "lib/pdf.min.js", "lib/pdf-lib.min.js", "split.js"],
      })
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
    return true;
  }
  if (msg.type === "download") {
    startDownload(msg)
      .then((id) => sendResponse({ ok: true, id }))
      .catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
    return true;
  }
  if (msg.type === "aiStatus") {
    getSettings().then((s) =>
      sendResponse({
        demo: s.demoMode,
        ready: !!s.apiKey && (s.provider !== "azure" || (!!s.endpoint && !!s.deployment)),
      })
    );
    return true;
  }
  if (msg.type === "openTranscript") {
    const q = new URLSearchParams(msg.params || {}).toString();
    chrome.tabs.create({ url: chrome.runtime.getURL("transcript.html" + (q ? "?" + q : "")) });
    return;
  }
  if (msg.type === "openOptions") {
    chrome.runtime.openOptionsPage();
  }
  if (msg.type === "checkNow") {
    checkDeadlines();
  }
});

// ---------- 到期提醒 ----------
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "eeai-check") checkDeadlines();
});

async function checkDeadlines() {
  const s = await getSettings();
  const { deadlines = [], notified = [] } = await chrome.storage.local.get(["deadlines", "notified"]);
  const now = Date.now();
  const limit = s.remindHours * 3600e3;
  const sent = new Set(notified);
  for (const it of deadlines) {
    const t = new Date(it.deadline).getTime();
    if (it.status === "done" || t < now || t - now > limit || sent.has(it.id)) continue;
    const hrs = Math.max(1, Math.round((t - now) / 3600e3));
    chrome.notifications.create("eeai|" + (it.url || EECLASS + "/dashboard") + "|" + it.id, {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: `⏰ 約 ${hrs} 小時後截止`,
      message: `【${it.course}】${it.title}`,
      priority: 2,
    });
    sent.add(it.id);
  }
  await chrome.storage.local.set({ notified: [...sent].slice(-300) });
}

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith("eeai|")) return;
  const url = id.split("|")[1];
  chrome.tabs.create({ url });
  chrome.notifications.clear(id);
});

// ---------- 教材下載＋智慧命名 ----------
// 先記下「這個網址要存成什麼名字」，等瀏覽器知道伺服器給的副檔名後再改名。
const pendingNames = new Map();

async function startDownload({ url, folder, base, ext }) {
  pendingNames.set(url, { folder, base, ext, t: Date.now() });
  try {
    return await chrome.downloads.download({ url, conflictAction: "uniquify", saveAs: false });
  } catch (e) {
    pendingNames.delete(url);
    throw e;
  }
}

// 使用者自己點的下載：autofile.js 會先送「待處理」，再補上課程資料夾
const autoMap = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of autoMap) if (now - v.t > 120000) autoMap.delete(k);
  for (const [k, v] of pendingNames) if (now - v.t > 300000) pendingNames.delete(k);
}, 60000);

const origName = (item) => (item.filename || "").split(/[\\/]/).pop();

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  // 1) 插件自己發起的下載：智慧命名
  const want = pendingNames.get(item.url) || pendingNames.get(item.finalUrl);
  if (want) {
    pendingNames.delete(item.url);
    pendingNames.delete(item.finalUrl);
    const orig = origName(item);
    let ext = want.ext || (orig.match(/\.[A-Za-z0-9]{1,6}$/) || [""])[0];
    if (!ext && /pdf/.test(item.mime)) ext = ".pdf";
    const base = want.base.replace(/[\\/:*?"<>|]/g, " ").trim() || orig.replace(/\.[^.]+$/, "");
    const name = base.toLowerCase().endsWith(ext.toLowerCase()) ? base : base + ext;
    suggest({ filename: `${want.folder}/${name}`, conflictAction: "uniquify" });
    return;
  }
  // 2) 使用者在 ee-class 上自己點的下載：放進課程資料夾、保留原檔名
  const auto = autoMap.get(item.url) || autoMap.get(item.finalUrl);
  if (auto) {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      autoMap.delete(item.url);
      autoMap.delete(item.finalUrl);
      const name = origName(item).replace(/[\\/:*?"<>|]/g, " ").trim();
      if (auto.folder && name) suggest({ filename: `${auto.folder}/${name}`, conflictAction: "uniquify" });
      else suggest();
    };
    if (auto.done) {
      finish();
      return;
    }
    auto.waiters.push(finish);
    setTimeout(finish, 3000); // 課程資料沒及時回來就照原本方式下載，不會卡住
    return true;
  }
  // 3) 其他 ee-class 下載（沒有攔到點擊）：從來源頁面判斷課程，用已快取的課程資料
  if (/^https:\/\/ncueeclass\.ncu\.edu\.tw\/filedownload\//.test(item.url)) {
    const m = (item.referrer || "").match(/\/course\/(?:bulletin\/)?(\d+)/);
    if (!m) return;
    chrome.storage.local.get(["courseMeta", "settings"]).then(({ courseMeta = {}, settings = {} }) => {
      const meta = courseMeta[m[1]];
      const name = origName(item);
      if (settings.autoFile === false || !meta || !meta.code || !name) return suggest();
      const yr = meta.year ? `${meta.year}${meta.sem ? "-" + meta.sem : ""}` : "";
      let nm = (meta.name || "").replace(/[*＊]/g, "");
      const mm = nm.match(/^([^A-Za-z]+?)\s+[A-Za-z]/);
      if (mm && /[\u4e00-\u9fff]/.test(mm[1])) nm = mm[1];
      const folder = "ee-class/" + [yr, meta.code, nm].filter(Boolean).join("_").replace(/[\\/:*?"<>|]/g, " ").trim();
      suggest({ filename: `${folder}/${name}`, conflictAction: "uniquify" });
    });
    return true;
  }
});
