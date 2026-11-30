// transcript.js — 逐字稿頁：把影音檔交給 Google Gemini，分段產生有時間戳的逐字稿。
//
// 流程：
//   1. 取得檔案：使用者從電腦選的檔案，或 ee-class 上「老師有開放下載」的影片（由側欄傳來下載網址）
//   2. 用 Gemini File API 分塊上傳（每塊 16MB，可顯示進度），等檔案處理完成（ACTIVE）
//   3. 每 10 分鐘一段呼叫 generateContent 產生逐字稿（一次輸出太長容易被截斷或漏字）
//      做完的段落存在瀏覽器，中途失敗可以接著做
//   4. 合併成 .txt／.srt，也可以再請 AI 整理「章節目錄＋重點＋可能考點」
//   5. 完成後刪除上傳到 Gemini 的檔案
// 只在擴充功能自己的頁面執行（有 host_permissions，不受網頁 CORS 限制）。
"use strict";

const API = "https://generativelanguage.googleapis.com";
const SEG = 600; // 每段秒數
const CHUNK = 16 * 1024 * 1024; // 上傳分塊大小（必須是 256KB 的倍數）
const MAX_BYTES = 2 * 1024 * 1024 * 1024; // 免費方案單檔上限 2GB

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const fromPage = params.get("src") ? { src: params.get("src"), title: params.get("title") || "ee-class 影片", folder: params.get("folder") || "ee-class/逐字稿" } : null;

let settings = {};
let stopped = false;
let result = null; // { title, folder, lines: [{t, text}] }
let notesText = "";
let lowRes = true; // 影片是否用低解析度讀取

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, "0");
const hms = (t) => `${pad(Math.floor(t / 3600))}:${pad(Math.floor((t % 3600) / 60))}:${pad(Math.floor(t % 60))}`;
const safe = (s) => String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "逐字稿";

function status(text, cls) {
  $("status").textContent = text;
  $("status").className = cls || "";
}
const progress = (r) => ($("prog").style.width = Math.round(Math.min(1, Math.max(0, r)) * 100) + "%");

// ---------- 初始化 ----------
(async function init() {
  $("ver").textContent = "v" + chrome.runtime.getManifest().version;
  const s = await chrome.storage.local.get("settings");
  settings = s.settings || {};
  if (fromPage) {
    $("fromPage").classList.remove("hidden");
    $("fromPage").textContent = `來自 ee-class：${fromPage.title}`;
    $("start").disabled = false;
  }
  if (!settings.demoMode && (settings.provider !== "gemini" || !settings.apiKey)) {
    status("逐字稿需要 Google Gemini 金鑰：請到設定頁把「AI 服務」選成 Google Gemini 並填入金鑰（或開啟示範模式）。", "bad");
  }
  $("file").addEventListener("change", () => {
    $("start").disabled = !$("file").files.length && !fromPage;
    if ($("file").files.length) $("fromPage").classList.add("hidden");
  });
  $("start").addEventListener("click", () => run().catch((e) => fail(e)));
  $("stop").addEventListener("click", () => { stopped = true; status("正在停止…（做完的段落已保存，之後可以接著做）"); });
  $("saveTxt").addEventListener("click", () => save(".txt", toTxt(), "text/plain"));
  $("saveSrt").addEventListener("click", () => save(".srt", toSrt(), "application/x-subrip"));
  $("makeNotes").addEventListener("click", () => makeNotes().catch((e) => fail(e)));
  $("saveNotes").addEventListener("click", () => save("_重點.md", notesText, "text/markdown"));
})();

function fail(e) {
  console.error("[逐字稿]", e);
  status("✗ " + (e && e.message ? e.message : String(e)), "bad");
  $("start").disabled = false;
  $("stop").classList.add("hidden");
}

// ---------- 主流程 ----------
async function run() {
  stopped = false;
  $("start").disabled = true;
  $("stop").classList.remove("hidden");
  progress(0);
  const file = $("file").files[0];
  const title = file ? file.name.replace(/\.[^.]+$/, "") : fromPage.title;
  const folder = file ? "ee-class/逐字稿" : fromPage.folder;

  if (settings.demoMode) return demoRun(title, folder);
  if (settings.provider !== "gemini" || !settings.apiKey) throw new Error("請先到設定頁選擇 Google Gemini 並填入金鑰。");

  // 1) 取得檔案
  let blob = file;
  if (!blob) {
    status("正在從 ee-class 下載影片…");
    const res = await fetch(fromPage.src, { credentials: "include" });
    const type = res.headers.get("content-type") || "";
    if (!res.ok || /text\/html/i.test(type)) throw new Error("這部影片 ee-class 沒有開放下載，無法產生逐字稿。若老師有另外提供檔案，可以從電腦選擇檔案。");
    blob = await res.blob();
  }
  if (blob.size > MAX_BYTES) throw new Error(`檔案有 ${(blob.size / 1073741824).toFixed(1)}GB，超過 Gemini 免費方案的 2GB 上限。可以先轉成音訊檔（例如 mp3）再試。`);
  const mime = mimeOf(blob, file ? file.name : fromPage.src);

  // 從電腦選的檔案：在頁面上放播放器，逐字稿的時間可以點
  const objUrl = URL.createObjectURL(blob);
  const duration = await mediaDuration(objUrl, mime);
  if (file) setupPlayer(objUrl, mime);
  if (!duration) throw new Error("讀不到檔案長度，可能不是支援的影音格式。");

  // 2) 續做：同一個檔案做過的段落直接沿用
  const key = "tr:" + (file ? `${file.name}|${file.size}|${file.lastModified}` : fromPage.src);
  const { transcriptJobs = {} } = await chrome.storage.local.get("transcriptJobs");
  const job = transcriptJobs[key] && transcriptJobs[key].duration === Math.round(duration) ? transcriptJobs[key] : { duration: Math.round(duration), segs: {} };
  const total = Math.ceil(duration / SEG);

  let uploaded = null;
  try {
    if (Object.keys(job.segs).length < total) {
      uploaded = await upload(blob, mime, title);
      await waitActive(uploaded);
    }
    // 3) 分段產生逐字稿
    let mode = mime.startsWith("video/") ? "clip" : "prompt";
    for (let i = 0; i < total; i++) {
      if (stopped) throw new Error("已停止。做完的段落已保存，再按一次「產生逐字稿」會接著做。");
      const start = i * SEG, end = Math.min(duration, start + SEG);
      progress(0.25 + (0.75 * i) / total);
      if (job.segs[i]) continue;
      status(`正在產生逐字稿：第 ${i + 1}/${total} 段（${hms(start)}–${hms(end)}）…`);
      let r;
      try {
        r = await transcribeSegment(uploaded, mime, start, end, mode);
      } catch (e) {
        // 有些格式不支援指定片段：改成用文字說明要聽寫的時間範圍
        if (mode === "clip" && e.status === 400) {
          mode = "prompt";
          r = await transcribeSegment(uploaded, mime, start, end, mode);
        } else throw e;
      }
      job.segs[i] = r;
      transcriptJobs[key] = job;
      await chrome.storage.local.set({ transcriptJobs: trimJobs(transcriptJobs, key) });
    }
  } finally {
    if (uploaded) deleteFile(uploaded).catch(() => {});
  }

  // 4) 合併
  const lines = [];
  for (let i = 0; i < total; i++) lines.push(...(job.segs[i] || []));
  lines.sort((a, b) => a.t - b.t);
  result = { title, folder, lines };
  progress(1);
  status(`✓ 完成：${lines.length} 行，長度 ${hms(duration)}。可以存成 .txt／.srt，或整理章節與重點。`, "ok");
  $("stop").classList.add("hidden");
  $("start").disabled = false;
  render();
}

// 只保留最近 5 個工作的暫存，避免佔用太多瀏覽器空間
function trimJobs(jobs, keep) {
  const keys = Object.keys(jobs);
  if (keys.length <= 5) return jobs;
  const out = {};
  keys.slice(-4).concat(keep).forEach((k) => jobs[k] && (out[k] = jobs[k]));
  return out;
}

function mimeOf(blob, name) {
  if (blob.type && /^(audio|video)\//.test(blob.type)) return blob.type;
  const ext = (String(name).split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1] || "";
  return { mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", aac: "audio/aac", ogg: "audio/ogg", flac: "audio/flac", webm: "video/webm", mov: "video/quicktime" }[ext.toLowerCase()] || "video/mp4";
}

function mediaDuration(url, mime) {
  return new Promise((resolve) => {
    const el = document.createElement(mime.startsWith("audio/") ? "audio" : "video");
    el.preload = "metadata";
    el.onloadedmetadata = () => resolve(isFinite(el.duration) ? el.duration : 0);
    el.onerror = () => resolve(0);
    el.src = url;
  });
}

function setupPlayer(url, mime) {
  let p = $("player");
  if (mime.startsWith("audio/") && p.tagName !== "AUDIO") {
    const a = document.createElement("audio");
    a.id = "player";
    a.controls = true;
    p.replaceWith(a);
    p = a;
  }
  p.src = url;
  p.classList.remove("hidden");
}

// ---------- Gemini API ----------
async function api(path, opt = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(API + path, { ...opt, headers: { "x-goog-api-key": settings.apiKey.trim(), ...(opt.headers || {}) } });
    if (res.ok) return res;
    const body = await res.text();
    let msg = body;
    try { msg = JSON.parse(body).error.message; } catch (e) {}
    // 超過每分鐘次數或伺服器忙碌：等一下再試
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      status(`Gemini 暫時忙碌或達到每分鐘上限，${30 * (attempt + 1)} 秒後重試…`);
      await sleep(30000 * (attempt + 1));
      continue;
    }
    const err = new Error(`Gemini 回應錯誤（${res.status}）：${String(msg).slice(0, 300)}${res.status === 429 ? "（可能已達免費方案每日上限，明天再試，做完的段落已保存）" : ""}`);
    err.status = res.status;
    throw err;
  }
}

// 分塊上傳（resumable upload），回傳 { name, uri, mimeType }
async function upload(blob, mime, title) {
  status("正在上傳到 Gemini…");
  const start = await api("/upload/v1beta/files", {
    method: "POST",
    headers: {
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(blob.size),
      "X-Goog-Upload-Header-Content-Type": mime,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: safe(title) } }),
  });
  const url = start.headers.get("x-goog-upload-url");
  if (!url) throw new Error("Gemini 沒有回傳上傳網址。");
  let info = null;
  for (let off = 0; off < blob.size; off += CHUNK) {
    if (stopped) throw new Error("已停止上傳。");
    const last = off + CHUNK >= blob.size;
    const res = await fetch(url, {
      method: "POST",
      headers: { "X-Goog-Upload-Command": last ? "upload, finalize" : "upload", "X-Goog-Upload-Offset": String(off) },
      body: blob.slice(off, Math.min(blob.size, off + CHUNK)),
    });
    if (!res.ok) throw new Error(`上傳失敗（${res.status}）`);
    progress((0.2 * Math.min(blob.size, off + CHUNK)) / blob.size);
    status(`正在上傳到 Gemini… ${Math.round((100 * Math.min(blob.size, off + CHUNK)) / blob.size)}%`);
    if (last) info = (await res.json()).file;
  }
  return info;
}

async function waitActive(file) {
  for (let i = 0; i < 120; i++) {
    const f = await (await api(`/v1beta/${file.name}`)).json();
    if (f.state === "ACTIVE") return Object.assign(file, f);
    if (f.state === "FAILED") throw new Error("Gemini 無法處理這個檔案（格式可能不支援）。");
    status(`Gemini 正在處理檔案…（${i * 5} 秒）`);
    progress(0.2 + Math.min(0.05, i * 0.002));
    await sleep(5000);
  }
  throw new Error("Gemini 處理檔案太久，請稍後再試。");
}

function deleteFile(file) {
  return api(`/v1beta/${file.name}`, { method: "DELETE" });
}

// 一段逐字稿：回傳 [{ t: 秒（從檔案開頭算）, text }]
async function transcribeSegment(file, mime, start, end, mode) {
  const len = end - start;
  const media = { fileData: { mimeType: file.mimeType || mime, fileUri: file.uri } };
  if (mode === "clip") media.videoMetadata = { startOffset: `${Math.floor(start)}s`, endOffset: `${Math.ceil(end)}s` };
  const range = mode === "clip" ? "這段影片片段，片段開頭記為 [00:00]" : `檔案中 ${hms(start)} 到 ${hms(end)} 這段，時間戳一律從整個檔案的開頭計算`;
  const prompt =
    `請把${range}的說話內容逐字聽寫成逐字稿。規則：\n` +
    "1. 每行格式「[HH:MM:SS] 內容」，大約每 10–30 秒或每一兩句換一行。\n" +
    "2. 用繁體中文；英文術語、人名、公式保留原文。\n" +
    "3. 逐字記錄，不要摘要、不要省略、不要加入說明或標題。沒有人說話的部分直接略過。\n" +
    "4. 有學生發問時，在內容前加「學生：」。";
  const body = {
    contents: [{ role: "user", parts: [media, { text: prompt }] }],
    generationConfig: { temperature: 0.1 },
  };
  // 影片用低解析度讀畫面就夠了（逐字稿主要靠聲音），可以省很多 token；模型不支援這個選項時就拿掉
  if (lowRes && mime.startsWith("video/")) body.generationConfig.mediaResolution = "MEDIA_RESOLUTION_LOW";
  const model = settings.geminiModel || "gemini-3.6-flash";
  const call = () => api(`/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let res;
  try {
    res = await call();
  } catch (e) {
    if (e.status !== 400 || !body.generationConfig.mediaResolution) throw e;
    lowRes = false;
    delete body.generationConfig.mediaResolution;
    res = await call();
  }
  const data = await res.json();
  const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
  const text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("");
  return parseLines(text, start, len, mode);
}

// 解析「[MM:SS] 內容」或「[HH:MM:SS] 內容」；片段模式的時間是相對片段開頭，要加上 start
function parseLines(text, start, len, mode) {
  const rows = [];
  text.split(/\r?\n/).forEach((line) => {
    const m = line.trim().match(/^\[?(\d{1,2}):(\d{2})(?::(\d{2}))?\]?\s*[-–:：]?\s*(.+)$/);
    if (!m) return;
    const t = m[3] != null ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
    rows.push({ t, text: m[4].trim() });
  });
  if (!rows.length && text.trim()) rows.push({ t: 0, text: text.trim().replace(/\s+/g, " ") });
  // 判斷時間是相對還是絕對：片段模式下若時間明顯超過片段長度，代表模型已經用了絕對時間
  const absolute = mode !== "clip" || rows.some((r) => r.t > len + 30);
  return rows.map((r) => ({ t: absolute ? r.t : start + r.t, text: r.text })).filter((r) => r.text);
}

// ---------- 顯示與存檔 ----------
function render() {
  $("resultCard").classList.remove("hidden");
  const box = $("lines");
  box.replaceChildren(
    ...result.lines.map((l) => {
      const row = document.createElement("div");
      row.className = "line";
      const b = document.createElement("button");
      b.className = "ts";
      b.textContent = hms(l.t);
      b.title = "跳到這個時間";
      b.onclick = () => seek(l.t);
      const span = document.createElement("span");
      span.textContent = l.text;
      row.append(b, span);
      return row;
    })
  );
}

function seek(t) {
  const p = $("player");
  if (!p.src) return;
  p.currentTime = t;
  p.play().catch(() => {});
  p.scrollIntoView({ behavior: "smooth", block: "center" });
}

function toTxt() {
  const head = `${result.title}\n逐字稿（Google Gemini 產生，可能有誤，請對照原始錄音）\n產生時間：${new Date().toLocaleString("zh-TW")}\n\n`;
  return head + result.lines.map((l) => `[${hms(l.t)}] ${l.text}`).join("\n") + "\n";
}

function toSrt() {
  const f = (t) => `${hms(t)},${String(Math.round((t % 1) * 1000)).padStart(3, "0")}`;
  return result.lines
    .map((l, i) => {
      const next = result.lines[i + 1];
      const end = Math.min(next ? next.t : l.t + 8, l.t + 8);
      return `${i + 1}\n${f(l.t)} --> ${f(Math.max(end, l.t + 1))}\n${l.text}\n`;
    })
    .join("\n");
}

async function save(suffix, text, type) {
  if (!result || !text) return;
  const url = URL.createObjectURL(new Blob(["﻿" + text], { type: type + ";charset=utf-8" }));
  // 交給背景服務下載（和其他下載一樣由它決定檔名與資料夾）
  const ext = suffix.match(/\.[a-z]+$/)[0];
  const base = safe(result.title) + suffix.slice(0, -ext.length);
  const r = await new Promise((res) => chrome.runtime.sendMessage({ type: "download", url, folder: result.folder, base, ext }, res));
  if (r && r.ok) status(`✓ 已存到「下載／${result.folder}」`, "ok");
  else fail(new Error((r && r.error) || "存檔失敗"));
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---------- 章節與重點 ----------
async function makeNotes() {
  if (!result) return;
  $("makeNotes").disabled = true;
  status("AI 正在整理章節與重點…");
  const transcript = result.lines.map((l) => `[${hms(l.t)}] ${l.text}`).join("\n");
  if (settings.demoMode) {
    await sleep(600);
    notesText = demoNotes();
  } else {
    const prompt =
      "以下是一堂大學課程的逐字稿（含時間戳）。請用繁體中文整理成：\n" +
      "## 章節目錄\n每行「[HH:MM:SS] 主題」，依時間順序，大約每 5–15 分鐘一個主題。\n" +
      "## 重點整理\n條列這堂課的核心觀念、定義與公式，每點註明出處時間 [HH:MM:SS]。\n" +
      "## 老師提醒與可能考點\n老師特別強調、說會考、或交代作業與期限的地方，附時間。沒有就寫「無」。\n" +
      "只能根據逐字稿內容，不要編造。\n\n" + transcript;
    const model = settings.geminiModel || "gemini-3.6-flash";
    const data = await (await api(`/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3 } }),
    })).json();
    const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
    notesText = parts.filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
  }
  $("notesCard").classList.remove("hidden");
  renderNotes(notesText);
  $("makeNotes").disabled = false;
  status("✓ 已整理章節與重點。", "ok");
}

// 筆記裡的 [HH:MM:SS] 變成可以點的時間
function renderNotes(text) {
  const box = $("notes");
  box.replaceChildren();
  text.split(/(\[\d{1,2}:\d{2}(?::\d{2})?\])/).forEach((part) => {
    const m = part.match(/^\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]$/);
    if (!m) return box.append(document.createTextNode(part));
    const t = m[3] != null ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
    const b = document.createElement("button");
    b.className = "ts";
    b.textContent = part;
    b.onclick = () => seek(t);
    box.append(b);
  });
}

// ---------- 示範模式 ----------
async function demoRun(title, folder) {
  const file = $("file").files[0];
  if (file) setupPlayer(URL.createObjectURL(file), mimeOf(file, file.name));
  for (let i = 1; i <= 5; i++) {
    status(`示範模式：正在產生逐字稿 第 ${i}/5 段…`);
    progress(i / 5);
    await sleep(250);
  }
  const demo = [
    [0, "好，各位同學，我們今天進到第八章，財務會計模組的關鍵績效指標。"],
    [24, "上禮拜我們講到資料倉儲怎麼把各個系統的資料整合起來，今天就來看整合之後可以算出哪些指標。"],
    [75, "第一個最常用的是 ROE，股東權益報酬率，就是淨利除以股東權益。"],
    [132, "ROE 可以再拆成三個部分，這就是杜邦分析：淨利率、資產週轉率、權益乘數。"],
    [210, "學生：老師，權益乘數高代表公司比較好嗎？"],
    [216, "不一定喔，權益乘數高代表負債比較多，風險也比較高，這個期末考很常考。"],
    [300, "接下來我們看流動比率和速動比率，這兩個是看短期償債能力的。"],
  ];
  result = { title, folder, lines: demo.map(([t, text]) => ({ t, text })) };
  status("✓ 示範模式：這是範例逐字稿，關閉示範模式並設定 Gemini 金鑰後就會轉你的檔案。", "ok");
  $("stop").classList.add("hidden");
  $("start").disabled = false;
  render();
}

function demoNotes() {
  return "## 章節目錄\n[00:00:00] 課程開場：第八章 財務會計模組的 KPI\n[00:01:15] ROE 股東權益報酬率\n[00:02:12] 杜邦分析三因子\n[00:05:00] 流動比率與速動比率\n\n" +
    "## 重點整理\n• ROE ＝ 淨利 ÷ 股東權益 [00:01:15]\n• 杜邦分析：ROE ＝ 淨利率 × 資產週轉率 × 權益乘數 [00:02:12]\n• 流動比率、速動比率衡量短期償債能力 [00:05:00]\n\n" +
    "## 老師提醒與可能考點\n• 權益乘數高代表負債多、風險高，「期末考很常考」 [00:03:36]";
}
