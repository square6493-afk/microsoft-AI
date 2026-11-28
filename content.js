// content.js — 在 ee-class 頁面右側加上「小幫手」側欄。
//
// 結構：
//   1. 小工具與共用函式（設定、AI 呼叫）
//   2. 側欄外框（Shadow DOM）、分頁切換
//   3. DeadlinesView  期限：最近事件＋作業清單，到期提醒
//   4. BulletinsView  公告：AI 摘要最新公告
//   5. ChatView       AI 助教：根據目前頁面回答問題
//   6. 示範資料與樣式（配色取自 ee-class）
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
  panel.append(header, tabBar, body);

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
    chat: safeView(ChatView, "AI 助教"),
  };
  Object.values(views).forEach((v) => body.append(v.el));

  let opened = false;
  let initialized = {};
  function toggle(force) {
    opened = force == null ? !opened : force;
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

    const el = h(
      "section",
      {},
      h(
        "div",
        { class: "toolbar" },
        h("button", { class: "btn primary", onclick: () => refresh(true) }, "重新整理"),
        h("button", { class: "btn", onclick: aiExtract, title: "用 AI 讀取本頁，找出期限" }, "用 AI 找本頁期限")
      ),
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
        status.textContent = `最近事件 ${events.length} 筆＋${courses.length} 門課的作業清單，共 ${items.length} 項｜${new Date(now).toLocaleTimeString("zh-TW")}`;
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

    function alertBox(msg) {
      status.textContent = msg;
    }

    function render() {
      const now = Date.now();
      const shown = items
        .filter((x) => !(hideDone.checked && x.status === "done"))
        .filter((x) => new Date(x.deadline) > now - 3 * 864e5) // 只顯示過期 3 天內
        .sort((a, b) => new Date(a.deadline) - new Date(b.deadline));
      if (!shown.length) {
        list.replaceChildren(h("div", { class: "empty" }, "目前沒有要交的東西。"));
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
      return h(
        "div",
        { class: `item u-${urgency}` },
        h(
          "div",
          { class: "imain" },
          h("a", { class: "title", href: x.url || "#" }, x.title, x.source === "ai" ? h("span", { class: "ai-tag" }, "AI 找到") : null),
          h("div", { class: "meta" }, h("span", { class: "course", title: x.course }, P.shortCourse(x.course)), h("span", { class: "type" }, x.type), badge)
        ),
        h(
          "div",
          { class: "iwhen" },
          h("div", { class: "cd" }, countdown(d)),
          h("div", { class: "when" }, "截止 " + fmtDate(d))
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
      h("p", { class: "muted small" }, "用 AI 整理所有課程最新 10 則公告的重點，依重要程度排列。"),
      h(
        "div",
        { class: "toolbar" },
        h("button", { class: "btn primary", onclick: () => run("latest") }, "摘要最新公告"),
        h("button", { class: "btn", onclick: () => run("page") }, "只摘要本頁")
      ),
      status,
      out
    );
    const TAG = { 考試: "t-exam", 作業: "t-hw", 停課調課: "t-cancel", 成績: "t-grade", 活動: "t-event" };
    const IMP = { high: "重要", medium: "注意", low: "參考" };

    // 讀取「最新公告」列表與前 10 則內文
    async function bulletinList() {
      const list = P.extractBulletinList(await fetchDoc("/dashboard/latestBulletin"), ORIGIN).slice(0, 10);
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
    function payloadOf(list) {
      const text = list
        .map((b, i) => `【公告 ${i + 1}】標題：${b.title}\n課程：${b.course}\n日期：${b.date}\n內文：${b.body}`)
        .join("\n\n");
      return {
        title: "ee-class 最新公告（所有課程）",
        url: ORIGIN + "/dashboard/latestBulletin",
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

    function aiCards(r) {
      const items = (r.items || []).sort(
        (a, b) => ["high", "medium", "low"].indexOf(a.importance) - ["high", "medium", "low"].indexOf(b.importance)
      );
      const cards = items.map((b) =>
        h(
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
          b.action ? h("div", { class: "action" }, "要做：" + b.action) : null
        )
      );
      return [h("div", { class: "overall" }, h("b", {}, "一句話總結："), r.overall || ""), ...cards];
    }

    async function run(mode) {
      out.replaceChildren(h("div", { class: "loading" }, "讀取公告中…"));
      status.textContent = "";
      try {
        const st = await aiStatus();
        if (st.demo) {
          out.replaceChildren(...aiCards(await askAI("bulletins", pageInfo())));
          return;
        }
        if (mode === "page") {
          const payload = pageInfo();
          if (!st.ready) return out.replaceChildren(needKeyBox("AI 摘要"), h("div", { class: "empty" }, `已讀取本頁 ${payload.text.length} 字，設定金鑰後即可摘要。`));
          out.replaceChildren(h("div", { class: "loading" }, "AI 整理中…"));
          return out.replaceChildren(...aiCards(await askAI("bulletins", payload)));
        }
        const list = await bulletinList();
        await fillBodies(list);
        if (!st.ready) return out.replaceChildren(needKeyBox("AI 摘要"), ...rawCards(list));
        out.replaceChildren(h("div", { class: "loading" }, `已讀取 ${list.length} 則公告，AI 整理中…`), ...rawCards(list));
        out.replaceChildren(...aiCards(await askAI("bulletins", payloadOf(list))));
      } catch (e) {
        status.textContent = "";
        out.replaceChildren(h("div", { class: "error" }, e.message));
      }
    }
    return { el };
  }


  // ================= 3. AI 助教 =================
  function ChatView() {
    const log = h("div", { class: "chatlog" });
    const input = h("textarea", {
      rows: 2,
      placeholder: "問問這一頁的內容…（Enter 送出，Shift+Enter 換行）",
      onkeydown: (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          send();
        }
      },
    });
    const history = [];
    const readInfo = h("div", { class: "readinfo" });
    const chips = ["整理這頁的重點", "這頁有什麼要交的？", "根據這頁出 3 題練習題"].map((q) =>
      h("button", { class: "chip", onclick: () => send(q) }, q)
    );
    const el = h(
      "section",
      { class: "chat" },
      readInfo,
      log,
      h("div", { class: "chips" }, chips),
      h("div", { class: "composer" }, input, h("button", { class: "btn primary", onclick: () => send() }, "送出"))
    );

    function init() {
      const t = pageInfo().text;
      readInfo.textContent = `會根據這一頁回答：${document.title.split("|")[0].trim().slice(0, 24)}（${t.length} 字）`;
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
      history.push({ role: "user", content: q });
      const wait = bubble("assistant pending", "思考中…");
      try {
        const info = pageInfo();
        const ans = await askAI("chat", { ...info, text: info.text.slice(0, 10000), history: history.slice(-10) });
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
    .tag { font-size: 11.5px; color: var(--sub); border: 1px solid var(--line); padding: 0 5px; border-radius: 2px; }
    .t-exam { color: var(--red); border-color: #e8c4bf; }
    .imp { font-size: 12px; color: var(--sub); }
    .imp-high .imp { color: var(--red); }
    .clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; font-size: 12.5px; }

    /* AI 助教 */
    .chat { display: flex; flex-direction: column; padding: 0; }
    .readinfo { font-size: 12px; color: var(--sub); padding: 6px 14px; border-bottom: 1px solid var(--line); }
    .chatlog { flex: 1; overflow-y: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
    .msg { max-width: 92%; white-space: pre-wrap; word-break: break-word; }
    .msg.user { align-self: flex-end; background: var(--tint); border: 1px solid var(--line); padding: 6px 10px; border-radius: 3px; }
    .msg.assistant { align-self: flex-start; padding: 0 0 0 10px; border-left: 2px solid var(--brand); }
    .msg.pending { color: var(--sub); } .msg.err { color: var(--red); border-left-color: var(--red); }
    .chips { display: flex; gap: 6px; flex-wrap: wrap; padding: 6px 14px; }
    .chip { border: 1px solid #c9c4be; background: #fff; color: var(--ink); border-radius: 3px; padding: 2px 8px; font-size: 12px; cursor: pointer; }
    .chip:hover { background: var(--tint); }
    .composer { display: flex; gap: 6px; padding: 8px 14px 12px; border-top: 1px solid var(--line); }
    textarea { flex: 1; resize: none; border: 1px solid #c9c4be; border-radius: 3px; padding: 6px 8px; font: inherit; font-size: 13px; }
    textarea:focus { border-color: var(--brand); outline: none; }
    `;
  }
})();
