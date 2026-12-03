// content.js — 在 ee-class 頁面右側加上「小幫手」側欄。
//
// 結構：
//   1. 小工具與共用函式（設定、AI 呼叫、行事曆連結、下載、課程資料、公告與行事曆讀取）
//   2. 側欄外框（Shadow DOM）、分頁切換、課程模式（在某門課頁面時只顯示那門課）
//   3. DeadlinesView  期限：最近事件＋作業清單＋行事曆＋公告日期，加到行事曆、到期提醒
//   4. BulletinsView  公告：AI 自動摘要（有快取）、公告日期轉行事曆、依單元排列與附件下載
//   5. MaterialsView  教材：最新教材／本頁／公告附件／整門課，智慧命名、分資料夾、PDF 拆頁
//   6. ChatView       AI 助教：根據目前頁面回答問題
//   7. 示範資料與樣式（配色取自 ee-class）
(function () {
  "use strict";
  if (window.__eeaiLoaded) return;
  window.__eeaiLoaded = true;

  const P = window.EEParser;
  const ORIGIN = location.origin;
  const CACHE_MIN = 30;
  const VERSION = chrome.runtime.getManifest().version;

  // ---------- 小工具 ----------
  const h = (tag, attrs = {}, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
    }
    kids.flat().forEach((c) => c != null && el.append(c.nodeType ? c : document.createTextNode(c)));
    return el;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pad = (n) => String(n).padStart(2, "0");
  const WEEK = "日一二三四五六";
  const fmtDate = (d) =>
    `${d.getMonth() + 1}/${d.getDate()} (${WEEK[d.getDay()]}) ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  function countdown(d) {
    const ms = d - Date.now();
    if (ms < 0) return "已過期";
    const hr = ms / 3600e3;
    if (hr < 1) return `剩 ${Math.max(1, Math.round(ms / 60000))} 分鐘`;
    if (hr < 24) return `剩 ${Math.round(hr)} 小時`;
    return `剩 ${Math.floor(hr / 24)} 天`;
  }
  const storage = {
    get: (k) => chrome.storage.local.get(k),
    set: (o) => chrome.storage.local.set(o),
  };
  let calApp = "outlook";
  const calName = () => (calApp === "google" ? "Google 日曆" : "Outlook");
  chrome.storage.local.get("settings").then(({ settings = {} }) => (calApp = settings.calendarApp || "outlook"));
  chrome.storage.onChanged.addListener((c) => c.settings && (calApp = (c.settings.newValue || {}).calendarApp || "outlook"));
  // 公告／行事曆裡的「事件」（考試、活動、停課）從那個時間開始；作業和「截止」類則是截止前 30 分鐘到截止
  const isEventItem = (x) => (x.source === "calendar" || x.source === "bulletin") && !/^(作業|截止)$/.test(x.type);
  // 「新增事件」連結（時間一律用 UTC，避免時區解析問題）
  function calendarUrl(x, d) {
    const isDeadline = !isEventItem(x);
    const start = isDeadline ? new Date(d.getTime() - 30 * 60000) : d;
    const end = isDeadline ? d : new Date(d.getTime() + 60 * 60000);
    const title = `${isDeadline ? "截止｜" : ""}${x.title}（${P.shortCourse(x.course)}）`;
    const body = `ee-class：${x.url && x.url !== "#" ? x.url : ORIGIN + "/dashboard"}`;
    if (calApp === "google") {
      const g = (t) => t.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
      const q = new URLSearchParams({ action: "TEMPLATE", text: title, dates: `${g(start)}/${g(end)}`, details: body, location: "ee-class" });
      return "https://calendar.google.com/calendar/render?" + q.toString();
    }
    const iso = (t) => t.toISOString().replace(/\.\d{3}Z$/, "Z");
    const q = new URLSearchParams({ rru: "addevent", subject: title, startdt: iso(start), enddt: iso(end), body, location: "ee-class" });
    return "https://outlook.office.com/calendar/action/compose?" + q.toString();
  }
  // 公告裡的日期 → 期限清單的項目（存在瀏覽器，期限分頁會一起顯示）
  function bulletinEventItem(b, courseId) {
    const ev = b && b.event;
    if (!ev || !ev.when) return null;
    const raw = String(ev.when).trim();
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + (ev.kind === "截止" ? "T23:59:00" : "T09:00:00") : raw.replace(" ", "T"));
    if (isNaN(d)) return null;
    return {
      id: `bul|${ev.what || b.title}|${d.getTime()}`,
      courseId: courseId || "",
      course: b.course || "",
      title: ev.what || b.title,
      type: ev.kind === "截止" ? "截止" : ev.kind || "活動",
      deadline: d.toISOString(),
      allDay: /^\d{4}-\d{2}-\d{2}$/.test(raw),
      status: "unknown",
      url: courseId ? `${ORIGIN}/course/bulletin/${courseId}` : ORIGIN + "/dashboard/latestBulletin",
      source: "bulletin",
      from: b.title,
    };
  }
  async function saveBulletinEvents(evs) {
    if (!evs.length) return;
    const { bulletinEvents = [] } = await storage.get("bulletinEvents");
    const keep = bulletinEvents.filter((e) => new Date(e.deadline) > Date.now() - 7 * 864e5 && !evs.some((n) => n.id === e.id));
    await storage.set({ bulletinEvents: [...keep, ...evs].slice(-200) });
  }

  async function settings() {
    const { settings = {} } = await storage.get("settings");
    return { demoMode: false, ...settings };
  }
  const aiStatus = () =>
    new Promise((r) => chrome.runtime.sendMessage({ type: "aiStatus" }, (x) => r(x || { demo: false, ready: false })));
  const needKeyBox = (what) =>
    h(
      "div",
      { class: "notice" },
      `${what}需要 AI 金鑰。`,
      h("button", { class: "link", onclick: () => chrome.runtime.sendMessage({ type: "openOptions" }) }, "前往設定"),
      "（可用免費的 Gemini 金鑰或 Azure OpenAI，也可開啟示範模式看效果）"
    );
  function askAI(task, payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: "ai", task, payload }, (res) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        res && res.ok ? resolve(res.result) : reject(new Error((res && res.error) || "未知錯誤"));
      });
    });
  }
  const pageInfo = () => ({ title: document.title, url: location.href, text: P.extractMainText(document) });

  // ---------- 外框（Shadow DOM，避免和 ee-class 的樣式互相干擾） ----------
  const host = h("div", { id: "eeai-root" });
  document.documentElement.append(host);
  const root = host.attachShadow({ mode: "open" });
  root.append(h("style", {}, CSS()));

  const fab = h("button", { class: "fab", title: "打開 ee-class 小幫手", onclick: () => toggle() }, "小幫手");
  const panel = h("aside", { class: "panel" });
  root.append(fab, panel);

  const tabs = [
    { id: "deadlines", label: "期限" },
    { id: "bulletins", label: "公告" },
    { id: "materials", label: "教材" },
    { id: "chat", label: "AI 助教" },
  ];
  let current = "deadlines";
  const tabBar = h(
    "nav",
    { class: "tabs" },
    tabs.map((t) => h("button", { "data-tab": t.id, onclick: () => show(t.id) }, t.label))
  );
  const demoBadge = h("span", { class: "demo", hidden: true }, "示範模式");
  const header = h(
    "header",
    {},
    h("div", { class: "brand" }, h("b", {}, "ee-class 小幫手"), h("span", { class: "ver" }, "v" + chrome.runtime.getManifest().version), demoBadge),
    h(
      "div",
      {},
      h("button", { class: "icon", title: "設定", onclick: () => chrome.runtime.sendMessage({ type: "openOptions" }) }, "設定"),
      h("button", { class: "icon close", title: "關閉", onclick: () => toggle(false) }, "×")
    )
  );
  const body = h("div", { class: "body" });
  // 課程模式：在某門課的頁面時，所有分頁只顯示這門課
  const scope = { cid: "", name: "", all: false };
  const scopeBar = h("div", { class: "scope", hidden: true });
  panel.append(header, tabBar, scopeBar, body);
  const inCourse = () => !!scope.cid && !scope.all;
  const scopeLabel = () => (scope.name ? P.shortCourse(scope.name) : "這門課");
  function renderScope() {
    if (!scope.cid) return (scopeBar.hidden = true);
    scopeBar.hidden = false;
    scopeBar.replaceChildren(
      h("span", {}, scope.all ? "顯示全部課程" : `只顯示：${scopeLabel()}`),
      h(
        "button",
        { class: "link", onclick: () => { scope.all = !scope.all; renderScope(); initialized = {}; show(current); } },
        scope.all ? `只看${scopeLabel()}` : "看全部課程"
      )
    );
  }

  // 每個分頁分開建立：某個分頁出錯時只影響那一頁，側欄和其他分頁照常可用
  function safeView(make, name) {
    try {
      return make();
    } catch (e) {
      console.error("[ee-class 小幫手] 分頁建立失敗：", name, e);
      return { el: h("section", {}, h("div", { class: "error" }, `「${name}」分頁暫時無法使用（${e.message}）。請把插件更新到最新版。`)) };
    }
  }
  const views = {
    deadlines: safeView(DeadlinesView, "期限"),
    bulletins: safeView(BulletinsView, "公告"),
    materials: safeView(MaterialsView, "教材"),
    chat: safeView(ChatView, "AI 助教"),
  };
  Object.values(views).forEach((v) => body.append(v.el));

  let opened = false;
  let initialized = {};
  // 等整個腳本載入完（getCourseMeta 等函式要用到的變數才準備好）再判斷課程
  Promise.resolve().then(async () => {
    const cid = courseIdFromPage();
    if (!cid) return;
    scope.cid = cid;
    scope.name = P.courseNameFromPage(document) || "";
    renderScope();
    const meta = await getCourseMeta(cid);
    if (meta && meta.name) {
      scope.name = meta.name;
      renderScope();
    }
  });
  let autoStarted = false;
  function toggle(force) {
    opened = force == null ? !opened : force;
    if (opened && !autoStarted && views.bulletins.autoRun) {
      autoStarted = true;
      views.bulletins.autoRun();
    }
    panel.classList.toggle("open", opened);
    fab.classList.toggle("hide", opened);
    if (opened) show(current);
  }
  async function show(id) {
    current = id;
    tabBar.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.tab === id));
    Object.entries(views).forEach(([k, v]) => (v.el.hidden = k !== id));
    const s = await settings();
    demoBadge.hidden = !s.demoMode;
    if (!initialized[id]) {
      initialized[id] = true;
      try {
        views[id].init && views[id].init();
      } catch (e) {
        console.error("[ee-class 小幫手] 分頁載入失敗：", id, e);
      }
    }
  }
  chrome.runtime.onMessage.addListener((m) => m.type === "toggle" && toggle());
  chrome.storage.onChanged.addListener((c) => {
    if (c.settings) {
      demoBadge.hidden = !(c.settings.newValue || {}).demoMode;
      initialized = {};
      if (opened) show(current);
    }
  });

  // ================= 1. 作業期限 =================
  function DeadlinesView() {
    const status = h("div", { class: "muted small" });
    const list = h("div", { class: "list" });
    const hideDone = h("input", { type: "checkbox", checked: true, onchange: () => render() });
    let items = [];
    let showFar = false;
    const noticeBox = h("div", { class: "notice", role: "status" });

    const el = h(
      "section",
      {},
      h(
        "div",
        { class: "toolbar" },
        h("button", { class: "btn primary", onclick: () => refresh(true) }, "重新整理"),
        h("button", { class: "btn", onclick: exportAll, title: "把所有還沒交的期限一次加到行事曆" }, "全部加到行事曆"),
        h("button", { class: "btn", onclick: aiExtract, title: "用 AI 讀取本頁，找出期限" }, "用 AI 找本頁期限")
      ),
      noticeBox,
      h("label", { class: "small check" }, hideDone, " 隱藏已繳交"),
      status,
      list
    );

    async function init() {
      const s = await settings();
      if (s.demoMode) {
        items = demoDeadlines();
        status.textContent = "示範資料｜到「設定」關閉示範模式即可讀取你的 ee-class";
        return render();
      }
      const { deadlines, deadlinesAt, deadlinesVer } = await storage.get(["deadlines", "deadlinesAt", "deadlinesVer"]);
      if (deadlines && deadlines.length && deadlinesVer === VERSION && Date.now() - deadlinesAt < CACHE_MIN * 60000) {
        items = deadlines.filter((a) => a.source !== "ai" || !deadlines.some((x) => x.source !== "ai" && sameTask(x.title, a.title)));
        status.textContent = `上次更新：${new Date(deadlinesAt).toLocaleTimeString("zh-TW")}`;
        render();
      } else {
        refresh(false);
      }
    }

    async function refresh(manual) {
      const s = await settings();
      if (s.demoMode) {
        items = demoDeadlines();
        return render();
      }
      list.replaceChildren(h("div", { class: "loading" }, "讀取中…"));
      try {
        // 1) ee-class 內建「最近事件」：一次取得所有課程的作業／測驗／問卷，含精確截止時間
        status.textContent = "正在讀取最近事件…";
        const evDoc = await fetchDoc("/dashboard/latestEvent");
        const events = P.extractLatestEvents(evDoc, ORIGIN);

        // 2) 課程清單：目前頁面＋儀表板＋最近事件裡出現的課程
        const courseMap = new Map();
        const addCourses = (doc, base) => P.extractCourses(doc, base).forEach((c) => !courseMap.has(c.id) && courseMap.set(c.id, c));
        addCourses(evDoc, ORIGIN);
        if (/^\/dashboard\/?$/.test(location.pathname)) addCourses(document, location.href);
        else addCourses(await fetchDoc("/dashboard"), ORIGIN);
        const courses = [...courseMap.values()];

        // 3) 各課程作業清單：取得「是否已繳交」，也補上最近事件沒列出的作業（每門課間隔 300ms）
        const fromLists = [];
        for (let i = 0; i < courses.length; i++) {
          const c = courses[i];
          status.textContent = `正在讀取 ${i + 1}/${courses.length}：${c.name}`;
          try {
            const doc = await fetchDoc(`/course/homeworkList/${c.id}`);
            const rows = P.extractHomeworkList(doc, ORIGIN, c);
            fromLists.push(...(rows || P.extractDeadlines(doc, ORIGIN, c)));
          } catch (e) {
            console.warn("[ee-class AI] 讀取失敗", c.name, e);
          }
          await sleep(300);
        }

        // 3b) 各課程行事曆：老師另外加的考試、報告、活動（作業清單裡沒有的才補上）
        const calItems = [];
        const now0 = new Date();
        const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        const calStart = ymd(new Date(now0.getTime() - 14 * 864e5)), calEnd = ymd(new Date(now0.getTime() + 180 * 864e5));
        for (let i = 0; i < courses.length; i++) {
          const c = courses[i];
          status.textContent = `正在讀取行事曆 ${i + 1}/${courses.length}：${c.name}`;
          try {
            const evs = await fetchCourseCalendar(c.id, calStart, calEnd);
            evs.forEach((e) => {
              const title = P.clean(String(e.title || "").replace(/<[^>]+>/g, " "));
              const raw = String(e.start || "");
              if (!title || !raw) return;
              let d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + "T23:59:00" : raw.replace(" ", "T"));
              if (isNaN(d)) return;
              const tag = P.kindTag(title);
              calItems.push({
                courseId: c.id,
                course: c.name,
                title,
                type: tag === "考試" ? "考試" : "行事曆",
                deadline: d.toISOString(),
                status: "unknown",
                url: `${ORIGIN}/course/calendar/${c.id}`,
                source: "calendar",
              });
            });
          } catch (e) {
            console.warn("[ee-class AI] 行事曆讀取失敗", c.name, e);
          }
          await sleep(200);
        }

        // 4) 合併：同一個作業網址只留一筆；時間以最近事件為準，繳交狀態以作業清單為準
        const byUrl = new Map();
        const keyOf = (x) => (x.url ? new URL(x.url).pathname : x.title + "|" + x.deadline);
        fromLists.forEach((x) => byUrl.set(keyOf(x), x));
        events.forEach((e) => {
          const k = keyOf(e);
          const old = byUrl.get(k);
          byUrl.set(k, old ? { ...old, deadline: e.deadline, course: e.course || old.course } : e);
        });
        const found = [...byUrl.values()];
        // 行事曆裡和作業同名的（同課程、同標題）就不重複列出
        const norm = (t) => P.clean(t).replace(/\s+/g, "").toLowerCase();
        const known = new Set(found.map((x) => norm(x.course) + "|" + norm(x.title)));
        calItems.forEach((x) => {
          const k = norm(x.course) + "|" + norm(x.title);
          if (!known.has(k)) {
            known.add(k);
            found.push(x);
          }
        });
        if (!found.length && !courses.length) {
          status.textContent = "";
          list.replaceChildren(
            h("div", { class: "empty" }, "讀不到資料。請確認已登入 ee-class；也可以打開任一課程的作業頁，按「用 AI 找本頁期限」。")
          );
          return;
        }
        const { aiDeadlines = [] } = await storage.get("aiDeadlines");
        const aiKeep = dedupe(aiDeadlines).filter((a) => !found.some((x) => sameTask(x.title, a.title)));
        if (aiKeep.length !== aiDeadlines.length) await storage.set({ aiDeadlines: aiKeep });
        items = [...found, ...aiKeep];
        const now = Date.now();
        await storage.set({ deadlines: items, deadlinesAt: now, deadlinesVer: VERSION });
        chrome.runtime.sendMessage({ type: "checkNow" });
        status.textContent = `最近事件 ${events.length} 筆＋${courses.length} 門課的作業清單與行事曆，共 ${items.length} 項｜${new Date(now).toLocaleTimeString("zh-TW")}`;
        render();
      } catch (e) {
        status.textContent = "";
        list.replaceChildren(h("div", { class: "error" }, "讀取失敗：" + e.message));
      }
    }

    async function aiExtract() {
      const st = await aiStatus();
      if (!st.demo && !st.ready) return list.prepend(needKeyBox("「用 AI 找本頁期限」"));
      status.textContent = "AI 正在閱讀本頁…";
      try {
        const r = await askAI("extractDeadlines", pageInfo());
        const add = (r.items || [])
          .map((x) => {
            const d = new Date(String(x.deadline).replace(" ", "T"));
            if (isNaN(d)) return null;
            return {
              id: `ai|${x.title}|${d.getTime()}`,
              courseId: courseIdFromPage(),
              course: x.course && x.course !== "未標示" ? x.course : P.courseNameFromPage(document) || document.title,
              title: x.title,
              type: x.type || "作業",
              deadline: d.toISOString(),
              status: x.status || "unknown",
              url: location.href,
              source: "ai",
            };
          })
          .filter(Boolean)
          .filter((a) => !items.some((x) => x.source !== "ai" && sameTask(x.title, a.title)));
        const s = await settings();
        if (!s.demoMode) {
          const { aiDeadlines = [] } = await storage.get("aiDeadlines");
          const merged = dedupe([...aiDeadlines, ...add]).filter((x) => new Date(x.deadline) > Date.now() - 7 * 864e5);
          await storage.set({ aiDeadlines: merged });
        }
        items = dedupe([...items, ...add]);
        if (!s.demoMode) await storage.set({ deadlines: items });
        status.textContent = add.length ? `AI 從本頁找到 ${add.length} 個新的期限，已加入清單。` : "AI 沒有找到清單裡還沒有的期限。";
        render();
      } catch (e) {
        status.textContent = "";
        list.prepend(h("div", { class: "error" }, e.message));
      }
    }

    // 一次匯出：存成 .ics（下載／ee-class／ee-class-期限.ics），再打開對應行事曆的匯入頁
    async function exportAll() {
      const future = withBulletins()
        .filter((x) => !inCourse() || x.courseId === scope.cid || (!x.courseId && P.shortCourse(x.course) === P.shortCourse(scope.name)))
        .filter((x) => x.status !== "done" && new Date(x.deadline) > Date.now());
      if (!future.length) return (status.textContent = "目前沒有要加到行事曆的期限。");
      const url = URL.createObjectURL(new Blob([P.toICS(future)], { type: "text/calendar;charset=utf-8" }));
      const r = await new Promise((res) =>
        chrome.runtime.sendMessage({ type: "download", url, folder: "ee-class", base: "ee-class-期限", ext: ".ics" }, res)
      );
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      if (!r || !r.ok) return (status.textContent = "存檔失敗：" + ((r && r.error) || "未知原因"));
      if (calApp === "google") {
        window.open("https://calendar.google.com/calendar/r/settings/export", "_blank", "noopener");
        showNotice(
          `已存成「下載／ee-class／ee-class-期限.ics」（${future.length} 項）。還差一步：在剛打開的 Google 日曆「匯入」頁，` +
            `按「從電腦選取檔案」選這個檔案，再按「匯入」，期限才會出現在行事曆上。`
        );
      } else {
        window.open("https://outlook.office.com/calendar/addcalendar", "_blank", "noopener");
        showNotice(
          `已存成「下載／ee-class／ee-class-期限.ics」（${future.length} 項）。還差一步：在剛打開的 Outlook 選「從檔案上傳」選這個檔案；` +
            `或直接按兩下檔案，用 Outlook 開啟後匯入。`
        );
      }
    }

    // 期限分頁上方的提示框（可關閉），用來說明「還差哪一步」
    function showNotice(text) {
      noticeBox.replaceChildren(h("span", {}, text), h("button", { class: "link", onclick: () => noticeBox.replaceChildren() }, "知道了"));
    }

    function alertBox(msg) {
      status.textContent = msg;
    }

    let bulletinEvs = [];
    storage.get("bulletinEvents").then(({ bulletinEvents = [] }) => { bulletinEvs = bulletinEvents; if (items.length) render(); });
    chrome.storage.onChanged.addListener((c) => { if (c.bulletinEvents) { bulletinEvs = c.bulletinEvents.newValue || []; render(); } });
    // 公告裡的日期：和既有項目同名、同一天的就不重複
    const withBulletins = () => [
      ...items,
      ...bulletinEvs.filter(
        (e) => !items.some((x) => sameTask(x.title, e.title) && Math.abs(new Date(x.deadline) - new Date(e.deadline)) < 864e5)
      ),
    ];

    function render() {
      const now = Date.now();
      if (scope.cid && !scope.name) {
        const hit = items.find((x) => x.courseId === scope.cid && x.course);
        if (hit) {
          scope.name = hit.course;
          renderScope();
        }
      }
      const shown = withBulletins()
        .filter((x) => !inCourse() || x.courseId === scope.cid || (!x.courseId && P.shortCourse(x.course) === P.shortCourse(scope.name)))
        .filter((x) => !(hideDone.checked && x.status === "done"))
        .filter((x) => new Date(x.deadline) > now - 3 * 864e5) // 只顯示過期 3 天內
        .sort((a, b) => new Date(a.deadline) - new Date(b.deadline));
      if (!shown.length) {
        list.replaceChildren(h("div", { class: "empty" }, inCourse() ? "這門課目前沒有要交的東西。" : "目前沒有要交的東西。"));
        return;
      }
      const groups = [
        ["已過期", (t) => t < now],
        ["24 小時內", (t) => t - now < 864e5],
        ["3 天內", (t) => t - now < 3 * 864e5],
        ["7 天內", (t) => t - now < 7 * 864e5],
        ["30 天內", (t) => t - now < 30 * 864e5],
        ["30 天以後", () => true],
      ];
      const used = new Set();
      const frag = [];
      for (const [name, test] of groups) {
        const g = shown.filter((x) => !used.has(x) && test(new Date(x.deadline).getTime()));
        if (!g.length) continue;
        g.forEach((x) => used.add(x));
        if (name === "30 天以後") {
          // 很久以後的（例如明年的繳交區）先收起來，避免把近期要做的事擠下去
          const box = h("div", { hidden: !showFar });
          g.forEach((x) => box.append(card(x)));
          const toggle = h("button", { class: "group fold", onclick: () => { showFar = !showFar; render(); } }, `${name}（${g.length}）${showFar ? "　收起" : "　展開"}`);
          frag.push(toggle, box);
        } else {
          frag.push(h("h4", { class: "group" }, `${name}（${g.length}）`));
          g.forEach((x) => frag.push(card(x)));
        }
      }
      list.replaceChildren(...frag);
    }

    function card(x) {
      const d = new Date(x.deadline);
      const ms = d - Date.now();
      const urgency = ms < 0 ? "over" : ms < 864e5 ? "red" : ms < 3 * 864e5 ? "amber" : "ok";
      const badge =
        x.status === "done"
          ? h("span", { class: "badge done" }, "已交")
          : x.status === "todo"
          ? h("span", { class: "badge todo" }, "未交")
          : null;
      const calBtn = h(
        "button",
        {
          class: "cal",
          title: `在${calName()}新增這個事件`,
          onclick: () => {
            window.open(calendarUrl(x, d), "_blank", "noopener");
            showNotice(`已在新分頁打開${calName()}，標題和時間都填好了。按頁面上方的「儲存」，才會真的加進行事曆。`);
          },
        },
        `加到 ${calName()}`
      );
      return h(
        "div",
        { class: `item u-${urgency}` },
        h(
          "div",
          { class: "imain" },
          h("a", { class: "title", href: x.url || "#" }, x.title, x.source === "ai" ? h("span", { class: "ai-tag" }, "AI 找到") : null),
          h("div", { class: "meta" }, h("span", { class: "course", title: x.course }, P.shortCourse(x.course)), h("span", { class: "type" }, x.source === "bulletin" ? `公告・${x.type}` : x.type), badge)
        ),
        h(
          "div",
          { class: "iwhen" },
          h("div", { class: "cd" }, countdown(d)),
          h("div", { class: "when" }, (isEventItem(x) ? "" : "截止 ") + (x.allDay ? fmtDate(d).replace(/ \d{2}:\d{2}$/, "") : fmtDate(d))),
          ms > 0 ? calBtn : null
        )
      );
    }

    return { el, init };
  }

  // 標題相同（忽略空白、標點、大小寫，或一個包含另一個）就當作同一件事
  const normT = (t) => String(t || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  function sameTask(a, b) {
    const x = normT(a), y = normT(b);
    return !!x && !!y && (x === y || (Math.min(x.length, y.length) >= 6 && (x.includes(y) || y.includes(x))));
  }

  function dedupe(arr) {
    const m = new Map();
    arr.forEach((x) => m.set(x.title + "|" + new Date(x.deadline).getTime(), x));
    return [...m.values()];
  }

  // 目前所在課程的編號：/course/40152、/course/bulletin/32456，或頁面麵包屑裡的課程連結
  function courseIdFromPage() {
    let m = location.pathname.match(/^\/course\/(\d+)/) || location.pathname.match(/^\/course\/(?:bulletin|material|homeworkList|info|calendar)\/(\d+)/);
    if (m) return m[1];
    const a = document.querySelector('.breadcrumb a[href^="/course/"]');
    m = a && a.getAttribute("href").match(/^\/course\/(\d+)/);
    return m ? m[1] : "";
  }

  async function fetchDoc(path) {
    const res = await fetch(new URL(path, ORIGIN), { credentials: "include" });
    if (!res.ok) throw new Error(`${path} 回應 ${res.status}`);
    if (/login|signin/i.test(res.url)) throw new Error("登入已過期，請重新登入 ee-class");
    return new DOMParser().parseFromString(await res.text(), "text/html");
  }

  // ================= 2. 公告摘要 =================
  function BulletinsView() {
    const out = h("div", { class: "list" });
    const status = h("div", { class: "muted small" });
    const el = h(
      "section",
      {},
      h("p", { class: "muted small" }, "打開小幫手時會自動用 AI 整理最新 10 則公告（在課程頁只整理這門課）；沒有新公告就沿用上次的結果。"),
      h(
        "div",
        { class: "toolbar" },
        h("button", { class: "btn primary", onclick: () => run(inCourse() ? "course" : "latest", { force: true }) }, "重新摘要"),
        h("button", { class: "btn", onclick: () => run("page") }, "只摘要本頁"),
        courseIdFromPage() ? h("button", { class: "btn", onclick: byUnit }, "本課公告依單元排列") : null
      ),
      status,
      out
    );
    const TAG = { 考試: "t-exam", 作業: "t-hw", 停課調課: "t-cancel", 成績: "t-grade", 活動: "t-event" };
    const IMP = { high: "重要", medium: "注意", low: "參考" };

    // 讀取「最新公告」列表與前 10 則內文
    async function bulletinList(courseOnly) {
      const list = (courseOnly
        ? await fetchCourseBulletins(scope.cid)
        : P.extractBulletinList(await fetchDoc("/dashboard/latestBulletin"), ORIGIN)
      ).slice(0, 10);
      if (!list.length) throw new Error("讀不到最新公告，請確認已登入 ee-class。");
      return list;
    }
    async function fillBodies(list) {
      for (let i = 0; i < list.length; i++) {
        status.textContent = `正在讀取公告 ${i + 1}/${list.length}…`;
        try {
          list[i].body = P.extractBulletinContent(await fetchDoc(list[i].dataUrl)).slice(0, 900);
        } catch (e) {
          list[i].body = "（內文讀取失敗）";
        }
        await sleep(200);
      }
      status.textContent = "";
    }
    function payloadOf(list, courseOnly) {
      const text = list
        .map((b, i) => `【公告 ${i + 1}】標題：${b.title}\n課程：${b.course}\n日期：${b.date}\n內文：${b.body}`)
        .join("\n\n");
      return {
        title: courseOnly ? `${scope.name} 最新公告` : "ee-class 最新公告（所有課程）",
        url: courseOnly ? `${ORIGIN}/course/bulletin/${scope.cid}` : ORIGIN + "/dashboard/latestBulletin",
        text,
      };
    }

    // 沒有 AI 也能看：原始公告清單（標題＋課程＋內文前段）
    function rawCards(list) {
      return list.map((b) =>
        h(
          "div",
          { class: "bulletin" },
          h("div", { class: "row" }, h("span", { class: "muted small" }, [b.course, b.date].filter(Boolean).join("　"))),
          h("div", { class: "title" }, b.title),
          h("div", { class: "summary clamp" }, b.body || "")
        )
      );
    }

    function aiCards(r, courseId) {
      const items = (r.items || []).sort(
        (a, b) => ["high", "medium", "low"].indexOf(a.importance) - ["high", "medium", "low"].indexOf(b.importance)
      );
      const evs = [];
      const cards = items.map((b) => {
        const ev = bulletinEventItem(b, courseId);
        let evRow = null;
        if (ev) {
          evs.push(ev);
          const d = new Date(ev.deadline);
          const future = d > Date.now();
          evRow = h(
            "div",
            { class: "evrow" },
            h("span", {}, `${ev.type}　${ev.allDay ? fmtDate(d).replace(/ \d{2}:\d{2}$/, "") : fmtDate(d)}　${ev.title}`),
            future
              ? h(
                  "button",
                  {
                    class: "cal",
                    onclick: () => {
                      window.open(calendarUrl(ev, d), "_blank", "noopener");
                      out.querySelector(".overall").after(
                        h("div", { class: "notice" }, `已打開${calName()}，按頁面上方的「儲存」才會加進行事曆。`)
                      );
                    },
                  },
                  `加到 ${calName()}`
                )
              : h("span", { class: "muted small" }, "已過")
          );
        }
        return h(
          "div",
          { class: `bulletin imp-${b.importance}` },
          h(
            "div",
            { class: "row" },
            h("span", { class: `tag ${TAG[b.tag] || ""}` }, b.tag || "其他"),
            h("span", { class: `imp` }, IMP[b.importance] || ""),
            h("span", { class: "muted small" }, [b.course, b.date].filter(Boolean).join("　"))
          ),
          h("div", { class: "title" }, b.title),
          h("div", { class: "summary" }, b.summary),
          b.action ? h("div", { class: "action" }, "要做：" + b.action) : null,
          evRow
        );
      });
      // 有日期的公告也放進「期限」分頁（示範模式不存）
      settings().then((s) => !s.demoMode && saveBulletinEvents(evs.filter((e) => new Date(e.deadline) > Date.now())));
      const n = evs.filter((e) => new Date(e.deadline) > Date.now()).length;
      return [
        h("div", { class: "overall" }, h("b", {}, "一句話總結："), r.overall || ""),
        n ? h("div", { class: "muted small evnote" }, `有 ${n} 則公告提到之後的日期，已加進「期限」分頁。`) : null,
        ...cards,
      ];
    }

    // 本課程所有公告（含分頁），依單元分組，不需要 AI；並列出每則公告的附件
    async function byUnit() {
      const cid = courseIdFromPage();
      out.replaceChildren(h("div", { class: "loading" }, "讀取本課公告中…"));
      try {
        const list = await fetchCourseBulletins(cid);
        if (!list.length) throw new Error("這門課沒有讀到公告。");
        const groups = P.groupByUnit(list, (b) => b.title, (b) => b.date);
        const attBox = new Map();
        const attStatus = h("div", { class: "muted small" }, "正在找公告附件…");
        out.replaceChildren(
          h("div", { class: "muted small" }, `共 ${list.length} 則公告，分成 ${groups.length} 組（點標題可開啟原文）`),
          attStatus,
          ...groups.map((g) =>
            h(
              "div",
              { class: "ugroup" },
              h("h4", { class: "group" }, `${g.label}（${g.items.length}）`),
              ...g.items.map((b) => {
                const tag = P.kindTag(b.title);
                const box = h("div", { class: "atts" });
                attBox.set(b, box);
                return h(
                  "div",
                  { class: "uwrap" },
                  h(
                    "a",
                    { class: "uitem", href: b.dataUrl, target: "_blank", rel: "noopener" },
                    tag ? h("span", { class: "tag " + (TAGK[tag] || "") }, tag) : null,
                    h("span", { class: "ut" }, b.title),
                    h("span", { class: "muted small" }, b.date)
                  ),
                  box
                );
              })
            )
          )
        );
        let n = 0, files = 0;
        const fallbackCourse = P.courseNameFromPage(document);
        await fetchBulletinAttachments(list, (b, courseName) => {
          n++;
          attStatus.textContent = `正在找公告附件 ${n}/${list.length}`;
          (b.attachments || []).forEach((f) => {
            files++;
            const item = attachmentItem(b, f, courseName || fallbackCourse, b.attachments.length, cid);
            const st = h("span", { class: "mstate" });
            const btn = h(
              "button",
              {
                class: "btn tiny",
                onclick: async () => {
                  btn.disabled = true;
                  try {
                    await applyCourseFolders([item]);
                    const note = await downloadOne(item, await currentSplitMode(), (t) => (st.textContent = t));
                    st.textContent = "✓ 已下載" + note;
                    st.className = "mstate ok";
                  } catch (e) {
                    st.textContent = "✗ " + e.message;
                    st.className = "mstate bad";
                    btn.disabled = false;
                  }
                },
              },
              "下載"
            );
            attBox.get(b).append(h("div", { class: "att" }, btn, h("span", { class: "aname" }, `${f.name}${f.size ? `　${f.size}` : ""}`), st));
          });
        });
        attStatus.textContent = files ? `找到 ${files} 個公告附件，按「下載」會自動命名並存到課程資料夾。` : "這門課的公告沒有附件。";
      } catch (e) {
        out.replaceChildren(h("div", { class: "error" }, e.message));
      }
    }
    const TAGK = { 考試: "t-exam", 練習: "t-hw", 投影片: "t-event", 解答: "t-grade", 成績: "t-grade", 座位表: "t-cancel" };

    // opts.force：不管有沒有新公告都重新摘要；opts.auto：打開小幫手時自動執行
    async function run(mode, opts = {}) {
      if (!opts.auto || !out.children.length) out.replaceChildren(h("div", { class: "loading" }, "讀取公告中…"));
      status.textContent = "";
      try {
        const st = await aiStatus();
        if (st.demo) {
          out.replaceChildren(...aiCards(await askAI("bulletins", pageInfo()), scope.cid));
          return;
        }
        const cid = mode === "course" || (mode === "page" && inCourse()) ? scope.cid : "";
        if (mode === "page") {
          const payload = pageInfo();
          if (!st.ready) return out.replaceChildren(needKeyBox("AI 摘要"), h("div", { class: "empty" }, `已讀取本頁 ${payload.text.length} 字，設定金鑰後即可摘要。`));
          out.replaceChildren(h("div", { class: "loading" }, "AI 整理中…"));
          return out.replaceChildren(...aiCards(await askAI("bulletins", payload), cid));
        }
        const courseOnly = mode === "course";
        const list = await bulletinList(courseOnly);
        // 最新公告和上次一樣 → 直接用上次的摘要，不再呼叫 AI
        const sig = list.map((b) => `${b.title}|${b.date}`).join("§");
        const key = courseOnly ? "c" + scope.cid : "all";
        const { bulletinCache = {} } = await storage.get("bulletinCache");
        const hit = bulletinCache[key];
        if (!opts.force && hit && hit.sig === sig && st.ready) {
          const t = new Date(hit.at).toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit" });
          const fresh = Date.now() - hit.at < 3 * 60000;
          out.replaceChildren(h("div", { class: "muted small" }, fresh ? `${t} 自動整理好的。` : `${t} 整理的結果，之後沒有新公告。`), ...aiCards(hit.result, cid));
          return;
        }
        await fillBodies(list);
        if (!st.ready) return out.replaceChildren(needKeyBox("AI 摘要"), ...rawCards(list));
        out.replaceChildren(h("div", { class: "loading" }, `已讀取 ${list.length} 則公告，AI 整理中…`), ...rawCards(list));
        const r = await askAI("bulletins", payloadOf(list, courseOnly));
        bulletinCache[key] = { sig, result: r, at: Date.now() };
        await storage.set({ bulletinCache });
        out.replaceChildren(...aiCards(r, cid));
      } catch (e) {
        status.textContent = "";
        out.replaceChildren(h("div", { class: "error" }, e.message));
      }
    }

    // 打開小幫手就先在背景整理（同一時間只跑一次）
    let running = null;
    async function autoRun() {
      const s = await settings();
      if (s.autoBulletins === false) return;
      if (!running) running = run(inCourse() ? "course" : "latest", { auto: true }).finally(() => (running = null));
      return running;
    }
    return { el, init: autoRun, autoRun };
  }


  // ================= 3. 教材下載＋智慧命名 =================
  function MaterialsView() {
    const status = h("div", { class: "muted small" });
    const list = h("div", { class: "list" });
    const selAll = h("input", { type: "checkbox", onchange: () => { items.forEach((x) => (x.checked = selAll.checked)); render(); } });
    const dlBtn = h("button", { class: "btn primary", onclick: downloadSelected }, "下載所選");
    const splitSel = h(
      "select",
      { class: "sel", title: "講義一頁好幾張投影片時，下載時自動拆成一張一頁", onchange: () => storage.set({ splitMode: splitSel.value }) },
      h("option", { value: "auto" }, "PDF 一頁多張時自動拆開"),
      h("option", { value: "off" }, "PDF：不拆頁"),
      h("option", { value: "2x2" }, "PDF：強制 2×2（四合一）"),
      h("option", { value: "3x2" }, "PDF：強制 3×2（六合一）"),
      h("option", { value: "2x1" }, "PDF：強制上下兩張"),
      h("option", { value: "1x2" }, "PDF：強制左右兩張")
    );
    storage.get("splitMode").then(({ splitMode }) => (splitSel.value = splitMode || "auto"));
    let items = [];
    const unitFolders = h("input", { type: "checkbox", checked: true, onchange: () => { storage.set({ matUnitFolders: unitFolders.checked }); render(); } });
    storage.get("matUnitFolders").then(({ matUnitFolders }) => { if (matUnitFolders === false) { unitFolders.checked = false; if (items.length) render(); } });
    const folderOf = (x) => (unitFolders.checked ? `${x.folder}/${P.unitFolder(x.title, x.section)}` : x.folder);
    const unitSort = h("input", { type: "checkbox", checked: true, onchange: () => { storage.set({ matUnitSort: unitSort.checked }); render(); } });
    storage.get("matUnitSort").then(({ matUnitSort }) => { if (matUnitSort === false) { unitSort.checked = false; if (items.length) render(); } });

    const el = h(
      "section",
      {},
      h("p", { class: "muted small" }, "下載後自動改名，依課程存到「下載／ee-class」裡。"),
      h(
        "div",
        { class: "toolbar" },
        h("button", { class: "btn primary", onclick: () => load("latest") }, "最新教材（全部課程）"),
        h("button", { class: "btn", onclick: () => load("page") }, "掃描本頁"),
        courseIdFromPage() ? h("button", { class: "btn", onclick: loadAttachments }, "本課公告附件") : null,
        courseIdFromPage() ? h("button", { class: "btn", onclick: () => loadWholeCourse(true) }, "整門課下載") : null,
        h("button", { class: "btn", onclick: aiRename, title: "用 AI 產生更清楚的檔名" }, "AI 命名")
      ),
      h(
        "div",
        { class: "toolbar" },
        splitSel,
        h("label", { class: "small check" }, unitSort, " 依單元排列"),
        h("label", { class: "small check", title: "在課程資料夾裡再依「第08章」「第09章」…分子資料夾" }, unitFolders, " 依單元分資料夾")
      ),
      status,
      list,
      h(
        "div",
        { class: "dlbar" },
        h("label", { class: "small check" }, selAll, " 全選"),
        h("button", { class: "btn", title: "打開下載的 ee-class 資料夾", onclick: () => chrome.runtime.sendMessage({ type: "openFolder" }) }, "打開資料夾"),
        dlBtn
      )
    );

    async function init() {
      const s = await settings();
      if (s.demoMode) {
        items = demoMaterials().map(withName);
        status.textContent = "示範資料｜示範模式不會真的下載";
        return render();
      }
      if (inCourse()) return loadWholeCourse(false);
      load(/\/(course|media)\//.test(location.pathname) ? "page" : "latest");
    }

    // 整門課：課程頁的教材＋所有公告附件，全部勾選，存到同一個課程資料夾
    async function loadWholeCourse(checkAll = true) {
      const cid = courseIdFromPage();
      list.replaceChildren(h("div", { class: "loading" }, "讀取課程教材中…"));
      try {
        const courseDoc = await fetchDoc(`/course/${cid}`);
        let courseName = P.courseNameFromPage(courseDoc) || P.courseNameFromPage(document);
        const mats = P.extractMaterials(courseDoc, `${ORIGIN}/course/${cid}`, courseName).map((m) => withName({ ...m, courseId: m.courseId || cid }));
        status.textContent = `教材 ${mats.length} 個，正在找公告附件…`;
        const bl = await fetchCourseBulletins(cid);
        const atts = [];
        let n = 0;
        const fromBulletin = await fetchBulletinAttachments(bl, (b, cn) => {
          n++;
          status.textContent = `教材 ${mats.length} 個，正在找公告附件 ${n}/${bl.length}…`;
          (b.attachments || []).forEach((f) => atts.push(attachmentItem(b, f, courseName || cn, b.attachments.length, cid)));
        });
        if (!courseName && fromBulletin) mats.forEach((m) => Object.assign(m, withName({ ...m, course: fromBulletin })));
        const seen = new Set();
        items = [...mats, ...atts].filter((x) => (seen.has(x.url) ? false : seen.add(x.url)));
        items.forEach((x) => (x.checked = !!checkAll));
        await applyCourseFolders(items);
        status.textContent = items.length
          ? `這門課共 ${items.length} 個檔案（教材 ${mats.length}、公告附件 ${atts.length}）${checkAll ? "，已全選，按「下載所選」開始" : "，勾選後按「下載所選」"}`
          : "";
        if (!items.length) return list.replaceChildren(h("div", { class: "empty" }, "這門課沒有找到可下載的檔案。"));
        render();
      } catch (e) {
        list.replaceChildren(h("div", { class: "error" }, "讀取失敗：" + e.message));
      }
    }

    async function loadAttachments() {
      const cid = courseIdFromPage();
      list.replaceChildren(h("div", { class: "loading" }, "讀取本課公告中…"));
      try {
        const bl = await fetchCourseBulletins(cid);
        const found = [];
        let n = 0;
        const fallbackCourse = P.courseNameFromPage(document);
        await fetchBulletinAttachments(bl, (b, courseName) => {
          n++;
          status.textContent = `正在找公告附件 ${n}/${bl.length}…`;
          (b.attachments || []).forEach((f) => found.push(attachmentItem(b, f, courseName || fallbackCourse, b.attachments.length, cid)));
        });
        items = found;
        await applyCourseFolders(items);
        status.textContent = items.length ? `找到 ${items.length} 個公告附件（本課）` : "";
        if (!items.length) return list.replaceChildren(h("div", { class: "empty" }, "這門課的公告沒有附件。"));
        render();
      } catch (e) {
        list.replaceChildren(h("div", { class: "error" }, "讀取失敗：" + e.message));
      }
    }

    function withName(m) {
      const n = P.smartName(m);
      return { ...m, folder: n.folder, name: n.base, checked: false, state: "" };
    }

    async function load(mode) {
      const s = await settings();
      if (s.demoMode) return init();
      list.replaceChildren(h("div", { class: "loading" }, "讀取教材中…"));
      try {
        let found;
        if (mode === "latest") {
          const doc = await fetchDoc("/dashboard/latestMaterial");
          found = P.extractMaterials(doc, ORIGIN).filter((m) => !inCourse() || m.courseId === scope.cid);
        } else {
          found = P.extractMaterials(document, location.href, P.courseNameFromPage(document));
          const pcid = courseIdFromPage();
          found.forEach((m) => (m.courseId = m.courseId || pcid));
        }
        items = found.map(withName);
        status.textContent = "讀取課程資料（學年、課號）…";
        await applyCourseFolders(items);
        status.textContent = items.length
          ? `找到 ${items.length} 個教材${mode === "latest" ? "（最新教材）" : "（本頁）"}`
          : "";
        if (!items.length) {
          list.replaceChildren(
            h("div", { class: "empty" }, mode === "latest" ? "最新教材中沒有找到檔案。可以打開某門課的教材頁，再按「掃描本頁」。" : "本頁沒有找到教材連結。")
          );
          return;
        }
        render();
      } catch (e) {
        list.replaceChildren(h("div", { class: "error" }, "讀取失敗：" + e.message));
      }
    }

    function render() {
      const n = items.filter((x) => x.checked).length;
      dlBtn.textContent = n ? `下載所選（${n}）` : "下載所選";
      dlBtn.disabled = !n;
      const card = (x) => {
          const cb = h("input", { type: "checkbox", checked: x.checked, onchange: () => { x.checked = cb.checked; render(); } });
          const nameInput = h("input", { class: "fname", value: x.name, oninput: () => (x.name = nameInput.value) });
          return h(
            "div",
            { class: "mat" + (x.checked ? " on" : "") },
            h(
              "div",
              { class: "row" },
              h("label", { class: "mtitle" }, cb, " ", x.title),
              x.state ? h("span", { class: "mstate " + (x.state.startsWith("✓") ? "ok" : x.state.startsWith("✗") ? "bad" : "") }, x.state) : null
            ),
            h("div", { class: "muted small" }, [x.course, x.date].filter(Boolean).join("　")),
            h("div", { class: "fnrow" }, h("span", { class: "folder", title: "下載／" + folderOf(x) }, folderOf(x).replace("ee-class/", "") + " / "), nameInput)
          );
      };
      if (!unitSort.checked) return list.replaceChildren(...items.map(card));
      // 依單元排序：先分課程，再依單元分組
      const byCourse = new Map();
      items.forEach((x) => {
        const k = x.course || "";
        if (!byCourse.has(k)) byCourse.set(k, []);
        byCourse.get(k).push(x);
      });
      const frag = [];
      byCourse.forEach((arr, course) => {
        if (byCourse.size > 1) frag.push(h("h4", { class: "cgroup" }, course || "未分類"));
        P.groupByUnit(arr, (x) => (P.unitOf(x.title) ? x.title : x.section || x.title), (x) => x.date).forEach((g) => {
          frag.push(h("h4", { class: "group" }, `${g.label}（${g.items.length}）`));
          g.items.sort((a, b) => a.title.localeCompare(b.title, "zh-Hant", { numeric: true })).forEach((x) => frag.push(card(x)));
        });
      });
      list.replaceChildren(...frag);
    }

    async function downloadSelected() {
      const s = await settings();
      const sel = items.filter((x) => x.checked);
      for (let i = 0; i < sel.length; i++) {
        const x = sel[i];
        status.textContent = `下載中 ${i + 1}/${sel.length}…`;
        x.state = "下載中…";
        render();
        try {
          if (s.demoMode) {
            await sleep(400);
            x.state = "✓ 示範（未實際下載）";
          } else {
            const note = await downloadOne({ ...x, folder: folderOf(x) }, splitSel.value, (t) => {
              x.state = t;
              render();
            });
            x.state = "✓ 已下載" + note;
          }
        } catch (e) {
          x.state = "✗ " + e.message;
        }
        x.checked = false;
        render();
        await sleep(500);
      }
      status.textContent = `完成：${sel.filter((x) => x.state.startsWith("✓")).length}/${sel.length} 個檔案`;
    }

    async function aiRename() {
      const st = await aiStatus();
      if (!st.demo && !st.ready) return list.prepend(needKeyBox("「AI 命名」"));
      const target = items.some((x) => x.checked) ? items.filter((x) => x.checked) : items;
      if (!target.length) return;
      status.textContent = `AI 正在命名 ${target.length} 個檔案…`;
      try {
        const r = await askAI("nameFiles", {
          items: target.map((x) => ({ course: x.course, title: x.title, date: x.date, suggest: x.name })),
        });
        (r.names || []).forEach((n, i) => target[i] && n && (target[i].name = P.safeName(n)));
        status.textContent = "已用 AI 改好檔名，還可以手動修改。";
        render();
      } catch (e) {
        status.textContent = "";
        list.prepend(h("div", { class: "error" }, e.message));
      }
    }

    return { el, init };
  }

  // ---------- 共用：下載一個檔案（智慧命名＋課程資料夾＋PDF 拆頁） ----------
  // x: { url, direct, folder, name }；mode: auto | off | 2x2 | 3x2 | 2x1 | 1x2；回傳附註文字
  async function downloadOne(x, mode, setState) {
    setState = setState || (() => {});
    const pageDoc = x.direct ? null : await fetchDoc(x.url);
    const url = x.direct ? x.url : P.findDownloadLink(pageDoc, x.url);
    // 有些老師關閉了「下載」，檢視頁只有投影片圖片：這時直接把投影片組成 PDF
    const allSlides = pageDoc ? P.extractSlideImages(pageDoc, x.url) : [];
    if (!url && !allSlides.length) throw new Error("沒有可下載的檔案（可能是外部連結或影片，請點開教材手動查看）");
    let ext = "";
    if (url) try {
      const head = await fetch(url, { method: "HEAD", credentials: "include" });
      if (/text\/html/i.test(head.headers.get("content-type") || "")) throw new Error("連結是網頁不是檔案（可能是外部連結，請點開教材手動查看）");
      ext = P.extFromHeaders(head.headers.get("content-disposition"), head.headers.get("content-type"), head.url);
    } catch (e) {
      if (/網頁不是檔案/.test(e.message)) throw e;
    }
    if (!ext && x.fileName) ext = (x.fileName.match(/\.[A-Za-z0-9]{1,6}$/) || [""])[0].toLowerCase();
    let dlUrl = url, note = "";
    // 簡報（.ppt／.pptx）：ee-class 檢視頁已經把每張投影片轉成圖片，組成一份 PDF（一頁一張），
    // 不用安裝 PowerPoint 也能打開，平板上也方便畫重點。設定頁可改回下載原檔。
    const slides = !url || /^\.pptx?$|^$/.test(ext) ? allSlides : [];
    if (slides.length && (!url || (await slideMode()) === "pdf")) {
      try {
        dlUrl = await slidesToPdf(slides, setState);
        note = `，已把 ${slides.length} 張投影片存成 PDF${url ? "" : "（老師未開放下載原檔）"}`;
        ext = ".pdf";
      } catch (e) {
        if (!url) throw new Error("投影片轉 PDF 失敗：" + e.message);
        console.warn("[ee-class AI] 投影片轉 PDF 失敗，改存原檔", e);
        dlUrl = url;
        note = "（轉 PDF 失敗，已存原檔）";
      }
    }
    if (ext === ".pdf" && mode !== "off" && dlUrl === url) {
      setState("下載中…");
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error(`下載失敗（${res.status}）`);
      let bytes = new Uint8Array(await res.arrayBuffer());
      try {
        setState("檢查排版中…");
        await loadPdfLibs();
        const g = mode === "auto" ? await window.EESplit.detectGrid(bytes) : { rows: +mode[0], cols: +mode[2] };
        if (g.rows * g.cols > 1) {
          setState(`拆頁中（${g.rows}×${g.cols}）…`);
          bytes = await window.EESplit.splitPdf(bytes, g.rows, g.cols, "horizontal");
          note = `，已拆成一張一頁（${g.rows}×${g.cols}）`;
        }
      } catch (e) {
        console.warn("[ee-class AI] 拆頁失敗，改存原檔", e);
        note = "（拆頁失敗，已存原檔）";
      }
      dlUrl = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
      setTimeout(() => URL.revokeObjectURL(dlUrl), 120000);
    }
    const r = await new Promise((res) =>
      chrome.runtime.sendMessage({ type: "download", url: dlUrl, folder: x.folder, base: P.safeName(x.name), ext }, res)
    );
    if (!r || !r.ok) throw new Error((r && r.error) || "下載失敗");
    return note;
  }

  async function slideMode() {
    const s = await settings();
    return s.slidesAs === "original" ? "original" : "pdf";
  }
  // 投影片圖片 → PDF：每張圖一頁，頁面大小依圖片比例（寬 720pt），回傳 blob 網址
  async function slidesToPdf(slides, setState) {
    await loadPdfLibs();
    const doc = await window.PDFLib.PDFDocument.create();
    for (let i = 0; i < slides.length; i++) {
      setState(`投影片轉 PDF ${i + 1}/${slides.length}…`);
      const res = await fetch(slides[i].url, { credentials: "include" });
      if (!res.ok) throw new Error(`第 ${slides[i].n} 張投影片讀取失敗（${res.status}）`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const img = slides[i].type === "png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
      const w = 720, h = (img.height / img.width) * w;
      doc.addPage([w, h]).drawImage(img, { x: 0, y: 0, width: w, height: h });
    }
    const out = await doc.save();
    const u = URL.createObjectURL(new Blob([out], { type: "application/pdf" }));
    setTimeout(() => URL.revokeObjectURL(u), 120000);
    return u;
  }

  // ---------- 共用：課程基本資料（學年學期、課號），快取在瀏覽器 ----------
  const metaMem = {};
  async function getCourseMeta(cid) {
    if (!cid) return null;
    if (metaMem[cid]) return metaMem[cid];
    const { courseMeta = {} } = await storage.get("courseMeta");
    if (courseMeta[cid] && courseMeta[cid].code) return (metaMem[cid] = courseMeta[cid]);
    try {
      const courseDoc = await fetchDoc(`/course/${cid}`);
      const infoA = [...courseDoc.querySelectorAll("a[href]")].find((a) => /課程資訊/.test(a.textContent));
      const infoDoc = await fetchDoc(infoA ? infoA.getAttribute("href") : `/course/info/${cid}`).catch(() => null);
      const meta = P.courseMetaFromPages(courseDoc, infoDoc);
      metaMem[cid] = meta;
      courseMeta[cid] = meta;
      await storage.set({ courseMeta });
      return meta;
    } catch (e) {
      return null;
    }
  }
  // 把清單裡每個檔案的課程資料夾改成「113-2_MT1032A_會計學」
  async function applyCourseFolders(list) {
    const ids = [...new Set(list.map((x) => x.courseId).filter(Boolean))];
    for (const id of ids) await getCourseMeta(id);
    list.forEach((x) => {
      const meta = x.courseId ? metaMem[x.courseId] : null;
      x.folder = "ee-class/" + P.courseFolder(meta, x.course);
    });
  }

  // ---------- 共用：課程行事曆 ----------
  // 行事曆頁面裡有 /ajax/sys.pages.course_calendar/getCalendarData/?courseId=…&ajaxAuth=… 的網址，
  // 加上 start/end（YYYY-MM-DD）就能取得事件 JSON：[{ title, start, end, className, … }]
  async function fetchCourseCalendar(cid, start, end) {
    const res = await fetch(`${ORIGIN}/course/calendar/${cid}`, { credentials: "include" });
    if (!res.ok) return [];
    const html = await res.text();
    const m = html.match(/['"](\/ajax\/sys\.pages\.course_calendar\/getCalendarData\/[^'"]*)['"]/);
    if (!m) return [];
    const u = new URL(m[1].replace(/&amp;/g, "&"), ORIGIN);
    u.searchParams.set("start", start);
    u.searchParams.set("end", end);
    const r = await fetch(u.href, { credentials: "include" });
    if (!r.ok) return [];
    const data = await r.json().catch(() => []);
    return Array.isArray(data) ? data : [];
  }

  // ---------- 共用：本課程的所有公告（含分頁）與附件 ----------
  async function fetchCourseBulletins(cid) {
    const first = await fetchDoc(`/course/bulletin/${cid}`);
    let list = P.extractBulletinList(first, ORIGIN);
    const pages = [...new Set([...first.querySelectorAll('.pagination a[href*="page="]')].map((a) => new URL(a.getAttribute("href"), ORIGIN).href))].slice(0, 9);
    for (const u of pages) {
      await sleep(200);
      list = list.concat(P.extractBulletinList(await fetchDoc(u), ORIGIN));
    }
    const seen = new Set();
    return list.filter((b) => (seen.has(b.dataUrl) ? false : seen.add(b.dataUrl)));
  }
  // 讀每則公告內文找附件（/filedownload/…），onEach(公告, 附件[]) 逐則回報
  async function fetchBulletinAttachments(list, onEach) {
    let courseName = "";
    for (const b of list) {
      try {
        const doc = await fetchDoc(b.dataUrl);
        if (!courseName) courseName = P.courseNameFromBulletin(doc);
        b.attachments = P.extractAttachments(doc, b.dataUrl);
      } catch (e) {
        b.attachments = [];
      }
      onEach && onEach(b, courseName);
      await sleep(150);
    }
    return courseName;
  }
  // 公告附件 → 下載項目（檔名用公告標題＋日期；一則公告多個附件時再加上原檔名）
  function attachmentItem(b, f, courseName, count, courseId) {
    const fileBase = f.name.replace(/\.[A-Za-z0-9]{1,6}$/, "");
    const m = {
      title: count > 1 ? `${b.title} ${fileBase}` : b.title,
      course: courseName || "",
      date: /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : "",
      url: f.url,
      direct: true,
      fileName: f.name,
      courseId: courseId || "",
    };
    const n = P.smartName(m);
    return { ...m, folder: n.folder, name: n.base, checked: false, state: "" };
  }
  async function currentSplitMode() {
    const { splitMode } = await storage.get("splitMode");
    return splitMode || "auto";
  }

  let pdfLibsReady = null;
  function loadPdfLibs() {
    if (window.EESplit && window.PDFLib && window.pdfjsLib) return Promise.resolve();
    if (!pdfLibsReady)
      pdfLibsReady = new Promise((resolve, reject) =>
        chrome.runtime.sendMessage({ type: "loadPdfLibs" }, (r) =>
          r && r.ok ? resolve() : ((pdfLibsReady = null), reject(new Error((r && r.error) || "PDF 工具載入失敗")))
        )
      );
    return pdfLibsReady;
  }

  function demoMaterials() {
    return [
      { title: "第5週 Lecture 05 資料倉儲架構.pdf", course: "資料倉儲與商業智慧 Data Warehouse & Business Intelligence", date: "2026-11-20" },
      { title: "Ch3 Interest Rates 上課講義", course: "金融機構與市場 Financial Institutions and Markets", date: "2026-11-18" },
      { title: "期末專題說明與評分標準", course: "機器學習概論 Introduction to machine learning", date: "2026-11-15" },
      { title: "W10 選擇權定價 Black-Scholes", course: "期貨與選擇權 Futures and Options", date: "2026-11-12" },
    ].map((m) => ({ ...m, url: "#", direct: true }));
  }

  // ================= 4. AI 助教 =================
  const MAX_SLIDES = 60; // 一次最多交給 AI 的投影片張數
  function ChatView() {
    const log = h("div", { class: "chatlog" });
    const input = h("textarea", {
      rows: 2,
      placeholder: "問問正在看的內容…（Enter 送出，Shift+Enter 換行）",
      onkeydown: (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          send();
        }
      },
    });
    const history = [];
    const readInfo = h("div", { class: "readinfo" });
    // 教材檢視頁的簡報是一張張圖片，頁面上幾乎沒有文字：把投影片圖片一起交給 AI（Gemini、Azure OpenAI 都看得懂圖片）
    const slideList = () => P.extractSlideImages(document, location.href);
    const onSlides = slideList().length > 0;
    const slideCache = new Map(); // 頁碼 → 縮小後的圖片（data URL）
    let readTimer = null;
    // 學生正在看的那一張：投影片圖片中，在畫面上露出面積最大的那張
    function currentSlide() {
      let best = 1, bestArea = 0;
      document.querySelectorAll("img").forEach((img) => {
        const m = (img.getAttribute("src") || "").match(/\/sysdata\/doc\/.+\/images\/(\d+)\.(jpe?g|png)/i);
        if (!m) return;
        const r = img.getBoundingClientRect();
        const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
        const hh = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
        const st = getComputedStyle(img);
        if (st.visibility === "hidden" || st.display === "none" || +st.opacity === 0) return;
        if (w * hh > bestArea) { bestArea = w * hh; best = +m[1]; }
      });
      return best;
    }
    // 按鈕上顯示簡短文字，實際交給 AI 的是完整的指示
    const SLIDE_ASK = {
      "白話解釋這一張": "請用白話解釋我現在看的這一張投影片：1) 這張在講什麼（兩三句）2) 出現的專有名詞、公式或圖表分別是什麼意思 3) 舉一個生活或新聞上的例子 4) 和前一張、後一張的關係。",
      "這張可能怎麼考？": "根據我現在看的這一張投影片，老師可能會怎麼出考題？請列出 2–3 個可能的考點，各附一題簡短的練習題和答案。",
      "整理整份簡報的重點": "請整理整份簡報的重點：先用一句話說明這一章在講什麼，再依投影片順序條列重點觀念（註明第幾張），最後列出可能的考點。",
    };
    const chips = (onSlides ? Object.keys(SLIDE_ASK) : ["整理這頁的重點", "這頁有什麼要交的？", "根據這頁出 3 題練習題"]).map((q) =>
      h("button", { class: "chip", onclick: () => send(q) }, q)
    );
    const trBox = h("div", { class: "trbox" });
    const el = h(
      "section",
      { class: "chat" },
      readInfo,
      trBox,
      log,
      h("div", { class: "chips" }, chips),
      h("div", { class: "composer" }, input, h("button", { class: "btn primary", onclick: () => send() }, "送出"))
    );

    // 逐字稿：影片頁且老師有開放下載才能用 ee-class 的影片；也可以從電腦選檔案
    async function openTranscript(src) {
      const q = { title: (document.querySelector(".breadcrumb li.active, h1") || {}).textContent || document.title };
      if (src) {
        const item = { courseId: courseIdFromPage(), course: P.courseNameFromPage(document) || "" };
        await applyCourseFolders([item]).catch(() => (item.folder = "ee-class/逐字稿"));
        Object.assign(q, { src, folder: (item.folder || "ee-class") + "/逐字稿" });
      }
      chrome.runtime.sendMessage({ type: "openTranscript", params: src ? { ...q, title: P.clean(q.title).replace(/\s*(下載|download)\s*$/i, "") } : {} });
    }
    function renderTranscriptBox() {
      const v = document.querySelector("video");
      const dl = document.querySelector('a[href*="/media/download/"], a[href*="/filedownload/"]');
      const upload = h("button", { class: "btn", onclick: () => openTranscript("") }, "從電腦選錄音／影片");
      if (!v) return trBox.replaceChildren(h("div", { class: "trrow" }, h("span", { class: "muted small" }, "逐字稿："), upload));
      trBox.replaceChildren(
        h(
          "div",
          { class: "trrow" },
          dl
            ? h("button", { class: "btn primary", onclick: () => openTranscript(new URL(dl.getAttribute("href"), location.href).href) }, "產生這部影片的逐字稿")
            : h("span", { class: "muted small" }, "這部影片未開放下載，無法產生逐字稿。"),
          upload
        )
      );
    }

    function init() {
      renderTranscriptBox();
      const t = pageInfo().text;
      const n = slideList().length;
      const name = document.title.split("|")[0].trim().slice(0, 24);
      readInfo.textContent = n ? `會根據你正在看的投影片回答：${name}` : `會根據這一頁回答：${name}（${t.length} 字）`;
      // 簡報頁：隨時顯示「正在看第幾張」，翻頁後問問題就會看新的那張
      if (n && !readTimer) {
        readTimer = setInterval(() => {
          if (!el.isConnected || el.closest("[hidden]")) return;
          readInfo.textContent = `會根據你正在看的投影片回答：${name}（第 ${currentSlide()}／${n} 張）`;
        }, 800);
      }
      if (!log.children.length)
        bubble("assistant", "可以問這一頁的內容，例如公告在說什麼、作業要交什麼，或請它出幾題練習題。");
    }
    function bubble(role, text) {
      const b = h("div", { class: `msg ${role}` }, text);
      log.append(b);
      log.scrollTop = log.scrollHeight;
      return b;
    }
    async function send(q) {
      q = (q || input.value).trim();
      if (!q) return;
      input.value = "";
      const st = await aiStatus();
      if (!st.demo && !st.ready) {
        log.append(needKeyBox("AI 助教"));
        log.scrollTop = log.scrollHeight;
        return;
      }
      bubble("user", q);
      // 簡報頁：預設只看「現在這一張」和前後各一張；要整份重點時才看全部
      const whole = q === "整理整份簡報的重點" || /整份|全部|整章|這一章|整個簡報/.test(q);
      const cur = onSlides ? currentSlide() : 0;
      const ask = SLIDE_ASK[q] || q;
      history.push({ role: "user", content: onSlides && !whole ? `（我現在在看第 ${cur} 張）${ask}` : ask });
      const wait = bubble("assistant pending", "思考中…");
      try {
        const info = pageInfo();
        let images, imageNote;
        if (onSlides && !st.demo) {
          const all = slideList();
          const pick = whole ? all.slice(0, MAX_SLIDES) : all.filter((x) => Math.abs(x.n - cur) <= 1);
          images = await loadSlides(pick, (i, n) => (wait.textContent = `讀取投影片 ${i}/${n}…`));
          imageNote = whole
            ? `以下是整份簡報的 ${pick.length} 張投影片，依序為第 ${pick[0].n} 到第 ${pick[pick.length - 1].n} 張。`
            : `學生現在正在看第 ${cur} 張。以下依序是第 ${pick.map((x) => x.n).join("、")} 張投影片（前後各一張供參考），請以第 ${cur} 張為主回答。`;
          wait.textContent = whole ? `AI 正在看整份簡報（${images.length} 張）…` : `AI 正在看第 ${cur} 張投影片…`;
        }
        const ans = await askAI("chat", { ...info, text: info.text.slice(0, 10000), images, imageNote, history: history.slice(-10) });
        wait.textContent = ans;
        wait.className = "msg assistant";
        history.push({ role: "assistant", content: ans });
      } catch (e) {
        wait.textContent = e.message;
        wait.className = "msg assistant err";
        history.pop();
      }
      log.scrollTop = log.scrollHeight;
    }
    // 投影片圖片縮小成寬 1024 的 JPEG（data URL），減少傳給 AI 的大小
    async function loadSlides(list, onProgress) {
      const out = [];
      const pick = list.slice(0, MAX_SLIDES);
      for (let i = 0; i < pick.length; i++) {
        if (slideCache.has(pick[i].n)) { out.push(slideCache.get(pick[i].n)); continue; }
        onProgress(i + 1, pick.length);
        const res = await fetch(pick[i].url, { credentials: "include" });
        if (!res.ok) continue;
        const bmp = await createImageBitmap(await res.blob());
        const scale = Math.min(1, 1024 / bmp.width);
        const c = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
        c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
        const blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.7 });
        const data = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
        slideCache.set(pick[i].n, data);
        out.push(data);
      }
      if (!out.length) throw new Error("讀不到投影片圖片，請重新整理頁面再試。");
      return out;
    }
    return { el, init };
  }

  // ---------- 示範資料 ----------
  function demoDeadlines() {
    const at = (days, hh, mm) => {
      const d = new Date();
      d.setDate(d.getDate() + days);
      d.setHours(hh, mm, 0, 0);
      return d.toISOString();
    };
    const rows = [
      ["計算機概論", "作業三：Python 迴圈練習", "作業", at(0, 23, 59), "todo"],
      ["微積分(一)", "第 4 章線上測驗", "測驗", at(1, 12, 0), "todo"],
      ["經濟學原理", "期中心得報告", "作業", at(2, 23, 59), "todo"],
      ["大一英文", "Unit 6 Reading Response", "作業", at(4, 23, 59), "todo"],
      ["通識：AI 與社會", "期末分組名單調查", "問卷", at(6, 17, 0), "unknown"],
      ["微積分(一)", "作業五：導數的應用", "作業", at(9, 23, 59), "todo"],
      ["計算機概論", "作業二：變數與型別", "作業", at(-2, 23, 59), "done"],
      ["經濟學原理", "第 3 章課後小考", "測驗", at(-1, 23, 59), "todo"],
    ];
    return rows.map(([course, title, type, deadline, status]) => ({
      id: course + title,
      course,
      title,
      type,
      deadline,
      status,
      url: "#",
      source: "demo",
    }));
  }

  // ---------- 樣式 ----------
  function CSS() {
    // 配色取自 ee-class：課程橫幅的灰褐色、連結藍、表格的淺灰分隔線
    return `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: "Microsoft JhengHei", "微軟正黑體", "Noto Sans TC", "PingFang TC", sans-serif; }
    :host { --brand: #8a7a6c; --brand-dark: #6f6155; --ink: #333; --sub: #777; --line: #e3e0dc; --bg: #fff; --tint: #f6f4f1; --link: #2a6db0; --red: #c0392b; --amber: #b9770e; --green: #2e7d32; }
    button { font: inherit; }
    button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible { outline: 2px solid var(--link); outline-offset: 1px; }

    /* 入口：貼在右側邊緣的直式書籤 */
    .fab { position: fixed; right: 0; top: 42%; z-index: 2147483646; writing-mode: vertical-rl; letter-spacing: 3px;
      padding: 12px 6px 12px 7px; border: none; border-radius: 4px 0 0 4px; background: var(--brand); color: #fff;
      font-size: 13px; cursor: pointer; box-shadow: -1px 1px 4px rgba(0,0,0,.18); }
    .fab:hover { background: var(--brand-dark); padding-right: 9px; }
    .fab.hide { display: none; }

    .panel { position: fixed; top: 0; right: 0; height: 100vh; width: 360px; max-width: 100vw; z-index: 2147483647;
      background: var(--bg); color: var(--ink); border-left: 1px solid #cfc9c2; box-shadow: -2px 0 8px rgba(0,0,0,.08);
      display: flex; flex-direction: column; transform: translateX(102%); transition: transform .18s ease-out; font-size: 13.5px; line-height: 1.5; }
    .panel.open { transform: none; }
    @media (prefers-reduced-motion: reduce) { .panel { transition: none; } }

    header { display: flex; justify-content: space-between; align-items: center; height: 44px; padding: 0 6px 0 14px; background: var(--brand); color: #fff; }
    .brand { display: flex; gap: 8px; align-items: baseline; font-size: 15px; }
    .ver { font-size: 11px; opacity: .75; }
    .demo { font-size: 11px; padding: 0 6px; border: 1px solid rgba(255,255,255,.7); border-radius: 3px; }
    .icon { background: none; border: none; color: #fff; font-size: 13px; cursor: pointer; padding: 4px 8px; border-radius: 3px; }
    .icon.close { font-size: 20px; line-height: 1; padding: 2px 8px 4px; }
    .icon:hover { background: rgba(255,255,255,.15); }

    .scope { display: flex; justify-content: space-between; align-items: center; padding: 5px 14px; font-size: 12.5px; background: #fbf8f3; border-bottom: 1px solid var(--line); color: var(--ink); }
    .scope[hidden] { display: none; }
    .tabs { display: flex; border-bottom: 1px solid var(--line); background: var(--tint); }
    .tabs button { flex: 1; border: none; background: none; padding: 9px 0 8px; cursor: pointer; color: var(--sub); border-bottom: 2px solid transparent; }
    .tabs button:hover { color: var(--ink); }
    .tabs button.active { color: var(--ink); font-weight: 700; border-bottom-color: var(--brand); background: var(--bg); }

    .body { flex: 1; overflow: hidden; display: flex; }
    section { flex: 1; overflow-y: auto; padding: 12px 14px 20px; }
    section[hidden] { display: none; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; align-items: center; }
    .btn { border: 1px solid #c9c4be; background: #fff; color: var(--ink); padding: 4px 10px; border-radius: 3px; cursor: pointer; font-size: 12.5px; }
    .btn:hover { background: var(--tint); border-color: #b5aea6; }
    .btn.primary { background: var(--brand); border-color: var(--brand); color: #fff; }
    .btn.primary:hover { background: var(--brand-dark); }
    .btn:disabled { opacity: .45; cursor: default; }
    .btn.tiny { padding: 1px 8px; font-size: 12px; }
    .sel { font-size: 12.5px; padding: 3px 4px; border: 1px solid #c9c4be; border-radius: 3px; background: #fff; color: var(--ink); max-width: 100%; }
    .link { background: none; border: none; color: var(--link); text-decoration: underline; cursor: pointer; padding: 0 3px; }
    .muted { color: var(--sub); } .small { font-size: 12px; }
    .check { display: inline-flex; align-items: center; gap: 4px; color: var(--sub); font-size: 12px; margin: 2px 8px 2px 0; }

    /* 清單：像 ee-class 的表格，用細線分隔 */
    .group { margin: 14px 0 0; padding: 0 0 4px; font-size: 12.5px; font-weight: 700; color: var(--ink); border-bottom: 1px solid #cfc9c2; }
    .group.fold { display: block; width: 100%; text-align: left; background: none; border: none; border-bottom: 1px solid #cfc9c2; cursor: pointer; color: var(--ink); font-weight: 700; }
    .group.fold:hover { color: var(--link); }
    .item { display: flex; gap: 10px; justify-content: space-between; text-decoration: none; color: inherit; padding: 8px 2px; border-bottom: 1px solid var(--line); }
    .item:hover { background: var(--tint); }
    .imain { min-width: 0; flex: 1; }
    .title { color: var(--link); line-height: 1.4; }
    .meta { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 2px; font-size: 12px; color: var(--sub); }
    .course { color: var(--sub); }
    .type { color: var(--sub); }
    .badge { font-size: 12px; }
    .badge.todo { color: var(--red); } .badge.done { color: var(--green); }
    .cal { margin-top: 3px; border: none; background: none; padding: 0; color: var(--link); font-size: 11.5px; cursor: pointer; }
    .cal:hover { text-decoration: underline; }
    a.title { text-decoration: none; display: block; }
    a.title:hover { text-decoration: underline; }
    .iwhen { text-align: right; white-space: nowrap; font-size: 12px; color: var(--sub); }
    .cd { font-size: 12.5px; color: var(--ink); }
    .u-red .cd { color: var(--red); font-weight: 700; }
    .u-amber .cd { color: var(--amber); }
    .u-over { opacity: .6; }
    .ai-tag { font-size: 11px; margin-left: 6px; color: var(--sub); border: 1px solid var(--line); padding: 0 4px; border-radius: 2px; }

    .empty, .loading { padding: 20px 4px; color: var(--sub); }
    .error { color: var(--red); background: #fdf3f2; border-left: 3px solid var(--red); padding: 8px 10px; margin: 6px 0; }
    .notice:empty { display: none; }
    .notice { background: #fbf8f3; border-left: 3px solid var(--brand); padding: 8px 10px; margin: 6px 0 10px; font-size: 12.5px; }

    /* 公告 */
    .overall { padding: 8px 10px; margin-bottom: 8px; background: var(--tint); border-left: 3px solid var(--brand); }
    .bulletin { padding: 9px 2px; border-bottom: 1px solid var(--line); }
    .bulletin .row { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
    .bulletin .title { color: var(--ink); font-weight: 700; margin: 2px 0; }
    .bulletin .summary { color: #444; }
    .bulletin .action { margin-top: 3px; font-size: 12.5px; color: var(--ink); }
    .evrow { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin-top: 5px; padding: 4px 8px; background: var(--tint); font-size: 12.5px; }
    .evnote { margin: -2px 0 6px; }
    .tag { font-size: 11.5px; color: var(--sub); border: 1px solid var(--line); padding: 0 5px; border-radius: 2px; }
    .t-exam { color: var(--red); border-color: #e8c4bf; }
    .imp { font-size: 12px; color: var(--sub); }
    .imp-high .imp { color: var(--red); }
    .clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; font-size: 12.5px; }
    .ugroup { margin-bottom: 2px; }
    .uitem { display: flex; gap: 8px; align-items: baseline; text-decoration: none; color: inherit; padding: 6px 2px; border-bottom: 1px solid var(--line); }
    .uitem:hover { background: var(--tint); }
    .uitem .ut { flex: 1; color: var(--link); }
    .atts { padding: 2px 0 4px 14px; border-bottom: 1px solid var(--line); }
    .atts:empty { display: none; }
    .att { display: flex; align-items: center; gap: 8px; font-size: 12px; padding: 2px 0; }
    .aname { flex: 1; color: #555; word-break: break-all; }

    /* 教材 */
    .cgroup { margin: 18px 0 0; font-size: 13.5px; color: var(--ink); }
    .mat { padding: 7px 2px 8px; border-bottom: 1px solid var(--line); }
    .mat.on { background: #fbf8f3; }
    .mat .row { display: flex; gap: 8px; align-items: baseline; }
    .mtitle { flex: 1; cursor: pointer; line-height: 1.4; }
    .mstate { font-size: 12px; color: var(--sub); white-space: nowrap; } .mstate.ok { color: var(--green); } .mstate.bad { color: var(--red); white-space: normal; }
    .fnrow { display: flex; align-items: center; gap: 4px; margin-top: 4px; padding-left: 20px; }
    .folder { font-size: 11.5px; color: var(--sub); white-space: nowrap; max-width: 45%; overflow: hidden; text-overflow: ellipsis; }
    .fname { flex: 1; min-width: 0; font-size: 12px; border: 1px solid var(--line); border-radius: 2px; padding: 2px 5px; color: var(--ink); background: #fff; }
    .fname:focus { border-color: var(--brand); outline: none; }
    .mat .muted.small { padding-left: 20px; }
    .dlbar { position: sticky; bottom: -20px; background: var(--bg); display: flex; justify-content: space-between; align-items: center; gap: 6px; padding: 8px 0 10px; border-top: 1px solid #cfc9c2; margin-top: 6px; }

    /* AI 助教 */
    .chat { display: flex; flex-direction: column; padding: 0; }
    .readinfo { font-size: 12px; color: var(--sub); padding: 6px 14px; border-bottom: 1px solid var(--line); }
    .chatlog { flex: 1; overflow-y: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
    .msg { max-width: 92%; white-space: pre-wrap; word-break: break-word; }
    .msg.user { align-self: flex-end; background: var(--tint); border: 1px solid var(--line); padding: 6px 10px; border-radius: 3px; }
    .msg.assistant { align-self: flex-start; padding: 0 0 0 10px; border-left: 2px solid var(--brand); }
    .msg.pending { color: var(--sub); } .msg.err { color: var(--red); border-left-color: var(--red); }
    .trbox { padding: 6px 14px; border-bottom: 1px solid var(--line); }
    .trrow { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .chips { display: flex; gap: 6px; flex-wrap: wrap; padding: 6px 14px; }
    .chip { border: 1px solid #c9c4be; background: #fff; color: var(--ink); border-radius: 3px; padding: 2px 8px; font-size: 12px; cursor: pointer; }
    .chip:hover { background: var(--tint); }
    .composer { display: flex; gap: 6px; padding: 8px 14px 12px; border-top: 1px solid var(--line); }
    textarea { flex: 1; resize: none; border: 1px solid #c9c4be; border-radius: 3px; padding: 6px 8px; font: inherit; font-size: 13px; }
    textarea:focus { border-color: var(--brand); outline: none; }
    `;
  }
})();
