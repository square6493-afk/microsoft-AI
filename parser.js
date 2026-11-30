// parser.js — 從 ee-class 頁面中解析課程與作業期限的純函式。
// 不依賴特定 CSS class，改用「網址規則 + 日期格式」辨識，ee-class 小改版也不容易壞。
(function (root) {
  "use strict";

  const COURSE_RE = /\/course\/(\d+)(?:[/?#]|$)/;
  const FULL_DATE_RE = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:\s*\([^)]*\))?\s+(\d{1,2}):(\d{2})/g;
  const HAS_DATE_RE = /\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}/;
  const SHORT_DATE_RE = /(?<![\d/-])(\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2})/g;

  function clean(s) {
    return (s || "").replace(/\s+/g, " ").trim();
  }

  function absUrl(href, base) {
    try {
      return new URL(href, base).href;
    } catch (e) {
      return "";
    }
  }

  // 1) 課程清單：找出所有 /course/<數字> 的連結
  function extractCourses(doc, base) {
    const map = new Map();
    doc.querySelectorAll("a[href]").forEach((a) => {
      const href = a.getAttribute("href") || "";
      let path;
      try {
        path = new URL(href, base).pathname;
      } catch (e) {
        return;
      }
      const m = path.match(/^\/course\/(\d+)\/?$/);
      if (!m) return;
      const name = clean(a.textContent);
      if (!name || name.length > 80) return;
      const prev = map.get(m[1]);
      if (!prev || name.length > prev.name.length) {
        map.set(m[1], { id: m[1], name, url: absUrl(`/course/${m[1]}`, base) });
      }
    });
    return [...map.values()];
  }

  // 2) 日期解析：支援 2026-12-04 23:59、2026/12/04 (五) 23:59、12-04 23:59
  function parseDates(text, now) {
    now = now || new Date();
    const out = [];
    let m;
    FULL_DATE_RE.lastIndex = 0;
    while ((m = FULL_DATE_RE.exec(text))) {
      const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
      if (!isNaN(d)) out.push(d);
    }
    if (out.length) return out;
    SHORT_DATE_RE.lastIndex = 0;
    while ((m = SHORT_DATE_RE.exec(text))) {
      const mo = +m[1], da = +m[2];
      if (mo < 1 || mo > 12 || da < 1 || da > 31) continue;
      let d = new Date(now.getFullYear(), mo - 1, da, +m[3], +m[4]);
      // 沒寫年份時，離現在超過半年就推到明年／去年
      const half = 182 * 864e5;
      if (d - now < -half) d = new Date(now.getFullYear() + 1, mo - 1, da, +m[3], +m[4]);
      else if (d - now > half) d = new Date(now.getFullYear() - 1, mo - 1, da, +m[3], +m[4]);
      out.push(d);
    }
    return out;
  }

  function typeFromHref(href) {
    if (/questionnaire|survey/i.test(href)) return "問卷";
    if (/exam|quiz|test/i.test(href)) return "測驗";
    if (/homework|assignment|report/i.test(href)) return "作業";
    return "作業";
  }

  function statusFromText(t) {
    if (/未繳|未交|尚未繳交|未完成|not submitted/i.test(t)) return "todo";
    if (/已繳|已交|已完成|已提交|submitted|completed/i.test(t)) return "done";
    return "unknown";
  }

  // 3) 作業期限：在表格列／清單項目中，同時有「作業類連結」與「日期」的就是一筆
  function extractDeadlines(doc, base, course, now) {
    const results = [];
    const seen = new Set();
    let rows = [...doc.querySelectorAll("tr")];
    if (!rows.some((r) => HAS_DATE_RE.test(r.textContent))) {
      rows = rows.concat([...doc.querySelectorAll("li, .list-group-item, .card")]);
    }

    for (const row of rows) {
      if (row.querySelector("tr")) continue; // 跳過包著整張表的外層
      const text = clean(row.textContent);
      if (!text || text.length > 600) continue;
      const dates = parseDates(text, now);
      if (!dates.length) continue;

      const links = [...row.querySelectorAll("a[href]")].filter((a) => clean(a.textContent));
      const taskLink =
        links.find((a) => /homework|exam|quiz|questionnaire|assignment/i.test(a.getAttribute("href"))) ||
        null;
      // 課程作業頁才接受沒有作業連結的列；儀表板上則一定要有作業連結，避免把公告當作業
      if (!taskLink && !course) continue;
      const titleEl = taskLink || links[0] || row.querySelector("td, th");
      const title = clean(titleEl ? titleEl.textContent : text.slice(0, 40));
      if (!title || /^(標題|名稱|作業名稱|title)$/i.test(title)) continue;

      const deadline = new Date(Math.max(...dates.map(Number)));
      const key = title + "|" + deadline.getTime();
      if (seen.has(key)) continue;
      seen.add(key);

      // 儀表板上的項目，嘗試從同列的課程連結判斷是哪一門課
      let courseName = course ? course.name : "";
      if (!courseName) {
        const cl = links.find((a) => COURSE_RE.test(a.getAttribute("href")) && a !== taskLink);
        if (cl) courseName = clean(cl.textContent);
      }

      results.push({
        id: key,
        course: courseName || "（未知課程）",
        title,
        type: taskLink ? typeFromHref(taskLink.getAttribute("href")) : "作業",
        deadline: deadline.toISOString(),
        status: statusFromText(text),
        url: taskLink ? absUrl(taskLink.getAttribute("href"), base) : course ? course.url : "",
        source: "page",
      });
    }
    return results;
  }

  // ---------- 以下針對中央 ee-class 的實際頁面結構（2026/11 實測） ----------
  const pathOf = (href, base) => {
    try {
      return new URL(href, base).pathname;
    } catch (e) {
      return "";
    }
  };
  const isTaskPath = (p) => /^\/course\/(homework|exam|questionnaire)\/\d+/.test(p);

  // 3a) /dashboard/latestEvent「最近事件」：#recentEventTable，欄位：標題｜來源｜期限
  //     期限欄只顯示日期，完整時間藏在 <div title="2026-11-23 18:30:59">
  function extractLatestEvents(doc, base, now) {
    const rows = doc.querySelectorAll("#recentEventTable tbody tr");
    const out = [];
    rows.forEach((tr) => {
      const links = [...tr.querySelectorAll("a[href]")];
      const task = links.find((a) => isTaskPath(pathOf(a.getAttribute("href"), base)));
      if (!task) return;
      const courseA = links.find((a) => /^\/course\/\d+\/?$/.test(pathOf(a.getAttribute("href"), base)));
      const dateCell = tr.querySelector("td.col-date") || tr.lastElementChild;
      const titled = dateCell && dateCell.querySelector("[title]");
      let raw = clean((titled && titled.getAttribute("title")) || (dateCell && dateCell.textContent));
      if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(raw)) raw += " 23:59"; // 只有日期時當天 23:59
      const dates = parseDates(raw, now);
      if (!dates.length) return;
      const titleEl = task.querySelector("[title]");
      const cidM = courseA && pathOf(courseA.getAttribute("href"), base).match(/^\/course\/(\d+)/);
      out.push({
        courseId: cidM ? cidM[1] : "",
        course: courseA ? clean(courseA.textContent) : "（未知課程）",
        title: clean((titleEl && titleEl.getAttribute("title")) || task.textContent),
        type: typeFromHref(task.getAttribute("href")),
        deadline: dates[0].toISOString(),
        status: "unknown",
        url: absUrl(task.getAttribute("href"), base),
        source: "event",
      });
    });
    return out;
  }

  // 3b) /course/homeworkList/<id>：#homeworkListTable
  //     欄位：項次｜名稱｜｜分組作業｜開放繳交｜期限(MM-DD HH:mm)｜繳交(✓ = fa-check)｜分數｜評語
  function extractHomeworkList(doc, base, course, now) {
    const table = doc.querySelector("#homeworkListTable");
    if (!table) return null; // 不是這種頁面，交給通用解析
    const ths = [...table.querySelectorAll("thead th, tr:first-child th")].map((th) => clean(th.textContent));
    const iDue = ths.findIndex((t) => /^期限|截止/.test(t));
    const iSub = ths.findIndex((t) => /^繳交$|已繳/.test(t));
    const out = [];
    table.querySelectorAll("tbody tr").forEach((tr) => {
      const cells = [...tr.children];
      const a = tr.querySelector('a[href*="/course/homework/"]');
      if (!a || iDue < 0 || !cells[iDue]) return;
      const dates = parseDates(clean(cells[iDue].textContent), now);
      if (!dates.length) return;
      const subCell = iSub >= 0 ? cells[iSub] : null;
      const done = subCell && subCell.querySelector(".fa-check, .fa-check-circle, .fs-text-success");
      const titleEl = a.querySelector("[title]");
      out.push({
        courseId: course ? course.id : "",
        course: course ? course.name : "",
        title: clean((titleEl && titleEl.getAttribute("title")) || a.textContent),
        type: "作業",
        deadline: dates[0].toISOString(),
        status: done ? "done" : "todo",
        url: absUrl(a.getAttribute("href"), base),
        source: "homeworkList",
      });
    });
    return out;
  }

  // 3c) /dashboard/latestBulletin「最新公告」：#bulletinMgrTable，欄位：項次｜標題｜課程｜公告日期
  //     公告內文要再讀標題連結的 data-url（/bulletin/content/...），內文在 .fs-text-break-word
  function extractBulletinList(doc, base) {
    return [...doc.querySelectorAll("#bulletinMgrTable tbody tr")]
      .map((tr) => {
        const a = tr.querySelector("a[data-url]");
        if (!a) return null;
        const cells = [...tr.children];
        const courseA = tr.querySelector('a[href*="/course/"]');
        const title = clean(a.getAttribute("data-modal-title") || a.textContent).replace(/\s*人氣\s*\(\d+\).*$/, "");
        return {
          title,
          course: courseA ? clean(courseA.textContent) : "",
          date: clean(cells[cells.length - 1].textContent),
          dataUrl: absUrl(a.getAttribute("data-url"), base),
        };
      })
      .filter(Boolean);
  }

  function extractBulletinContent(doc) {
    const el = doc.querySelector(".fs-text-break-word") || doc.querySelector(".modalBox") || doc.body;
    return clean(el.textContent);
  }

  // ---------- 教材下載 ----------
  const FILE_EXT_RE = /\.(pdf|pptx?|docx?|xlsx?|zip|rar|7z|txt|csv|ipynb|py|r|java|cpp?|h|mp4|mp3|m4a|png|jpe?g|gif)$/i;
  const DL_HINT_RE = /download|attach|getfile|readfile|read_attach|\/file\/|\/files\/|\/sys\/res\//i;

  function isDownloadHref(href, base) {
    const p = pathOf(href, base);
    return FILE_EXT_RE.test(p) || DL_HINT_RE.test(href || "");
  }
  function isMaterialHref(href, base) {
    const p = pathOf(href, base);
    return /^\/media\/[a-z]+\/\d+/i.test(p) || /\/course\/material/i.test(p) || isDownloadHref(href, base);
  }

  // 從列表頁（最新教材、課程教材頁或任何頁面）找出教材連結
  // 中央 ee-class 實測：課程頁教材是 li.xtree-node，連結 /media/doc/<id>；
  // 同列還有 href="#" 的「閱讀時間」連結（不能當課程名）；左側選單的「上課教材」不是教材。
  const NAV_SEL = "nav, .nav, aside, .sidebar, .navbar, .fs-sidebar, [class*='sidebar'], [class*='menu']";
  const isRealHref = (h) => h && !/^(#|javascript:)/i.test(h.trim());
  const pad2 = (n) => String(n).padStart(2, "0");

  function rowDate(text, now) {
    now = now || new Date();
    let m = text.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
    m = text.match(/(?<![\d:])(\d{1,2})-(\d{1,2})(?![\d:])/); // 「11-22」沒寫年份
    if (m && +m[1] >= 1 && +m[1] <= 12 && +m[2] >= 1 && +m[2] <= 31) {
      let y = now.getFullYear();
      if (new Date(y, +m[1] - 1, +m[2]) - now > 31 * 864e5) y -= 1; // 未來超過一個月 → 去年
      return `${y}-${pad2(m[1])}-${pad2(m[2])}`;
    }
    return "";
  }

  // 課程頁的章節標題：「2. Chapter 1 The Crucial Role…」→ { "2": "Chapter 1 The Crucial Role…" }
  function sectionHeadings(doc) {
    const map = {};
    doc.querySelectorAll("li.xtree-node, .xtree-node").forEach((li) => {
      const head = li.querySelector(":scope > .header, :scope > div") || li;
      const t = clean(head.textContent);
      const m = t.match(/(?:^|\s)(\d+)\.\s+(?!\d)(.+?)(?:\s+期限.*)?$/);
      if (m && !/(?:^|\s)\d+\.\d+\s/.test(t) && !map[m[1]]) map[m[1]] = m[2].slice(0, 80);
    });
    return map;
  }

  // 從列表頁（最新教材、課程頁或任何頁面）找出教材連結
  function extractMaterials(doc, base, ctxCourse) {
    const seen = new Map();
    const sections = sectionHeadings(doc);
    doc.querySelectorAll("a[href]").forEach((a) => {
      const href = a.getAttribute("href");
      if (!isRealHref(href) || !isMaterialHref(href, base)) return;
      if (a.closest(NAV_SEL)) return; // 左側選單
      const p = pathOf(href, base);
      if (/\/course\/material/i.test(p) && !/\/course\/material\/[^/]+\/\d+/.test(p) && /\(\d+\)\s*$/.test(clean(a.textContent))) return;
      const url = absUrl(href, base);
      // 教材檢視頁的「下載」(/media/download/N) 和清單裡的 /media/doc/N 是同一份教材：只留一筆，以檢視頁為準
      const mid = (p.match(/^\/media\/(?:doc|download)\/(\d+)/i) || [])[1];
      const key = mid ? "media:" + mid : url;
      if (seen.has(key) && !(mid && /^\/media\/doc\//i.test(p) && seen.get(key).direct)) return;
      const row = a.closest("tr, li, .list-group-item, .card") || a.parentElement;
      const titleEl = a.querySelector("[title]");
      let title = clean((titleEl && titleEl.getAttribute("title")) || a.getAttribute("title") || a.textContent);
      if (/^(下載|download)$/i.test(title)) {
        // 只寫「下載」的按鈕：用頁面標題當教材名稱
        const h = doc.querySelector(".breadcrumb li.active, h1");
        title = h ? clean(h.textContent).replace(/\s*(下載|download)\s*$/i, "") : "";
      }
      if (!title || title.length < 2 || /^\d{1,3}(:\d{2}){1,2}$/.test(title)) return;
      const courseA =
        row &&
        [...row.querySelectorAll("a[href]")].find(
          (x) =>
            isRealHref(x.getAttribute("href")) &&
            /^\/course\/\d+\/?$/.test(pathOf(x.getAttribute("href"), base)) &&
            /[\u4e00-\u9fffA-Za-z]/.test(x.textContent)
        );
      const rowText = row ? clean(row.textContent) : "";
      const sec = rowText.match(/(?:^|\s)(\d+)\.\d+\s/);
      const cidM = courseA && pathOf(courseA.getAttribute("href"), base).match(/^\/course\/(\d+)/);
      seen.set(key, {
        courseId: cidM ? cidM[1] : "",
        section: sec && sections[sec[1]] ? sections[sec[1]] : "",
        title,
        course: courseA ? clean(courseA.textContent) : ctxCourse || "",
        date: rowDate(rowText.replace(/\d{1,3}:\d{2}:\d{2}/g, " ")),
        url,
        direct: isDownloadHref(href, base),
      });
    });
    return [...seen.values()];
  }

  // 課程名稱：麵包屑裡「我的首頁」之後、功能名稱（公告、教材…）之前的那一項
  const SECTION_RE = /^(公告|課程活動|上課教材|教材|行事曆|課程資訊|討論區|作業|測驗|問卷|互評|即時回饋|小組專區|出缺勤|成績計算|成績|筆記)$/;
  function courseNameFromPage(doc) {
    const items = [...doc.querySelectorAll(".breadcrumb li, ol.breadcrumb > *")]
      .map((li) => clean(li.textContent))
      .filter((t) => t && !/首頁/.test(t));
    const named = items.filter((t) => !SECTION_RE.test(t));
    if (named.length) return named[named.length - 1];
    const head = doc.querySelector(".fs-course-name, .course-name, .navbar .course-title");
    return head ? clean(head.textContent) : "";
  }
  // 公告內文頁裡的課程連結文字是「, 會計學 Accounting」
  function courseNameFromBulletin(doc) {
    const a = doc.querySelector('a[href^="/course/"]');
    return a ? clean(a.textContent).replace(/^[,，、\s]+/, "") : "";
  }
  // 課程基本資料：課程頁橫幅「會計學 Accounting (MT1032A)」＋課程資訊頁「學期 1132」→ 113 學年第 2 學期
  function courseMetaFromPages(courseDoc, infoDoc) {
    const banner = clean((courseDoc && courseDoc.querySelector(".fs-banner-title")) ? courseDoc.querySelector(".fs-banner-title").textContent : "");
    let code = (banner.match(/\(([A-Za-z0-9-]{4,12})\)\s*$/) || [])[1] || "";
    let name = banner.replace(/\s*\([A-Za-z0-9-]{4,12}\)\s*$/, "");
    const info = infoDoc ? clean(infoDoc.body.textContent) : "";
    if (!code) code = (info.match(/課程代碼\s*([A-Za-z0-9-]{4,12})/) || [])[1] || "";
    if (!name) name = (info.match(/課程名稱\s*(.+?)\s*學分/) || [])[1] || "";
    const sem = info.match(/學期\s*(\d{2,3})([123])(?!\d)/) || info.match(/(\d{2,3})\s*學年度?\s*第?\s*([123一二三])\s*學期/);
    const semNo = sem ? ({ 一: "1", 二: "2", 三: "3" }[sem[2]] || sem[2]) : "";
    return { code, name, year: sem ? sem[1] : "", sem: semNo };
  }
  // 課程資料夾：113-2_MT1032A_會計學（缺哪一段就省略）
  function courseFolder(meta, fallbackName) {
    const nm = shortCourse((meta && meta.name) || fallbackName || "");
    if (!meta) return nm;
    const yr = meta.year ? `${meta.year}${meta.sem ? "-" + meta.sem : ""}` : "";
    return safeName([yr, meta.code, nm].filter(Boolean).join("_")) || nm;
  }

  // 公告附件：<a href="/filedownload/…">ch14_5Ecustom中文版.pdf (6.3 MB)</a>
  function extractAttachments(doc, base) {
    const seen = new Set();
    return [...doc.querySelectorAll('a[href*="/filedownload/"], a[href*="download"]')]
      .map((a) => {
        const text = clean(a.textContent);
        const m = text.match(/^(.*?)\s*\(([\d.]+\s*[KMG]?B)\)\s*$/i);
        return { name: (m ? m[1] : text) || "附件", size: m ? m[2] : "", url: absUrl(a.getAttribute("href"), base) };
      })
      .filter((f) => f.url && !seen.has(f.url) && seen.add(f.url));
  }

  // 在教材檢視頁中找出真正的下載網址（按分數挑最像的）
  // 教材檢視頁（/media/doc/…）會把簡報轉成一張張圖片：/sysdata/doc/…/images/1.jpg、2.jpg…
  // 依頁碼排好回傳，可以用來把 .ppt 轉成 PDF
  function extractSlideImages(doc, base) {
    const seen = new Map();
    doc.querySelectorAll("img[src], img[data-src], img[data-original]").forEach((img) => {
      const u = img.getAttribute("src") || img.getAttribute("data-src") || img.getAttribute("data-original");
      const m = u && u.match(/\/sysdata\/doc\/.+\/images\/(\d+)\.(jpe?g|png)(?:[?#]|$)/i);
      if (m && !seen.has(+m[1])) seen.set(+m[1], { n: +m[1], url: absUrl(u, base), type: /png/i.test(m[2]) ? "png" : "jpg" });
    });
    return [...seen.values()].sort((a, b) => a.n - b.n);
  }

  function findDownloadLink(doc, base) {
    const cands = [];
    doc.querySelectorAll("a[href], [data-url], [data-href], iframe[src], embed[src], object[data], source[src]").forEach((el) => {
      const u = el.getAttribute("href") || el.getAttribute("data-url") || el.getAttribute("data-href") || el.getAttribute("src") || el.getAttribute("data");
      if (!u || u.startsWith("javascript") || u === "#") return;
      let score = 0;
      if (el.hasAttribute("download")) score += 5;
      if (DL_HINT_RE.test(u)) score += 4;
      if (/\/filedownload\//i.test(u)) score += 3; // 中央 ee-class 的下載網址
      if (FILE_EXT_RE.test(pathOf(u, base))) score += 3;
      if (/下載|download/i.test(el.textContent || el.getAttribute("title") || "")) score += 3;
      if (/^(iframe|embed|object|source)$/i.test(el.tagName) && score > 0) score += 1;
      if (score > 0) cands.push({ url: absUrl(u, base), score });
    });
    cands.sort((a, b) => b.score - a.score);
    return cands.length ? cands[0].url : "";
  }

  // 從回應標頭判斷副檔名（Content-Disposition 檔名優先，其次 Content-Type）
  const MIME_EXT = {
    "application/pdf": ".pdf",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "application/vnd.ms-powerpoint": ".ppt",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/msword": ".doc",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.ms-excel": ".xls",
    "application/zip": ".zip",
    "application/x-zip-compressed": ".zip",
    "text/plain": ".txt",
    "video/mp4": ".mp4",
    "image/png": ".png",
    "image/jpeg": ".jpg",
  };
  function extFromHeaders(disposition, type, url) {
    let name = "";
    const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(disposition || "");
    const plain = /filename="?([^";]+)"?/i.exec(disposition || "");
    try {
      name = star ? decodeURIComponent(star[1].replace(/"/g, "")) : plain ? plain[1] : "";
    } catch (e) {
      name = plain ? plain[1] : "";
    }
    const m = name.match(/\.[A-Za-z0-9]{1,6}$/) || pathOf(url || "", "https://x/").match(FILE_EXT_RE);
    if (m) return m[0].startsWith(".") ? m[0].toLowerCase() : "." + m[1].toLowerCase();
    const t = (type || "").split(";")[0].trim().toLowerCase();
    return MIME_EXT[t] || "";
  }

  // 智慧命名（規則版；有 AI 金鑰時可再用 AI 改得更好）
  function shortCourse(name) {
    let s = clean(name).replace(/[*＊]/g, "");
    const m = s.match(/^([^A-Za-z]+?)\s+[A-Za-z]/); // 「資料倉儲與商業智慧 Data Warehouse…」→ 中文部分
    if (m && /[一-鿿]/.test(m[1])) s = m[1];
    return safeName(s).slice(0, 30) || "未分類";
  }
  function safeName(s) {
    return clean(String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")).replace(/\.+$/, "");
  }
  function smartName(m) {
    let title = safeName(m.title).replace(FILE_EXT_RE, "");
    let tag = "";
    const w = title.match(/第\s*(\d{1,2})\s*週|week\s*0*(\d{1,2})|\bW0*(\d{1,2})\b/i);
    const c = title.match(/第\s*(\d{1,2})\s*章|ch(?:apter|ap)?\.?\s*0*(\d{1,2})\b/i);
    const l = title.match(/lec(?:ture)?\.?\s*0*(\d{1,2})\b|第\s*(\d{1,2})\s*講/i);
    const num = (mm) => String(mm.slice(1).find(Boolean)).padStart(2, "0");
    const hit = w || c || l;
    if (w) tag = "W" + num(w);
    else if (c) tag = "Ch" + num(c);
    else if (l) tag = "L" + num(l);
    if (hit) {
      const rest = clean(title.replace(hit[0], " ")).replace(/^[\s_\-–:：|｜.]+|[\s_\-–:：|｜]+$/g, "");
      if (rest) title = rest;
      else tag = ""; // 標題就只有「Chap001」→ 不再重複加 Ch01
    }
    title = title.replace(/[\s_\-–]+$/g, "");
    const date = (m.date || "").replace(/-/g, "");
    const base = [date, tag, title.slice(0, 60)].filter(Boolean).join("_");
    return { folder: "ee-class/" + shortCourse(m.course), base };
  }

  // ---------- 依單元分組 ----------
  // 支援：第13章、第十章、第八章、CH14、ch12、Chap001、Chapter 3、第5週、Week 5、Lecture 2、第2講、單元3、Unit 3
  function cnNum(t) {
    if (/^\d+$/.test(t)) return +t;
    const d = { 零: 0, 〇: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    if (t === "十") return 10;
    const m = t.match(/^([一二兩三四五六七八九])?十([一二三四五六七八九])?$/);
    if (m) return (m[1] ? d[m[1]] : 1) * 10 + (m[2] ? d[m[2]] : 0);
    return t.length === 1 && t in d ? d[t] : NaN;
  }
  function unitOf(title) {
    const t = clean(title);
    let m = t.match(/第\s*([0-9]{1,2}|[一二兩三四五六七八九十]{1,3})\s*(章|單元|講|週|周|課|回)/);
    if (m) {
      const n = cnNum(m[1]);
      const kind = { 章: "章", 單元: "單元", 講: "講", 週: "週", 周: "週", 課: "課", 回: "回" }[m[2]];
      if (n >= 0) return { kind, num: n };
    }
    m = t.match(/(?:^|[^A-Za-z])(?:ch|chap|chapter)\.?\s*0*(\d{1,2})(?!\d)/i);
    if (m) return { kind: "章", num: +m[1] };
    m = t.match(/(?:^|[^A-Za-z])(?:week|wk)\.?\s*0*(\d{1,2})(?!\d)|\bW0*(\d{1,2})\b/i);
    if (m) return { kind: "週", num: +(m[1] || m[2]) };
    m = t.match(/(?:^|[^A-Za-z])(?:lecture|lec)\.?\s*0*(\d{1,2})(?!\d)/i);
    if (m) return { kind: "講", num: +m[1] };
    m = t.match(/(?:^|[^A-Za-z])(?:unit|lesson)\s*0*(\d{1,2})(?!\d)/i);
    if (m) return { kind: "單元", num: +m[1] };
    return null;
  }
  function unitLabel(u) {
    if (!u) return "其他";
    return u.kind === "單元" ? `單元 ${u.num}` : `第 ${u.num} ${u.kind}`;
  }
  // 單元資料夾名稱（補零方便排序）：第08章、第05週、單元03；認不出來 → 其他
  function unitFolder(title, section) {
    const u = unitOf(title) || (section ? unitOf(section) : null);
    if (!u) return "其他";
    const n = String(u.num).padStart(2, "0");
    return u.kind === "單元" ? `單元${n}` : `第${n}${u.kind}`;
  }

  // 公告／教材類型標籤
  function kindTag(title) {
    const t = title || "";
    if (/解答|勾題|answer|solution/i.test(t)) return "解答";
    if (/座位/.test(t)) return "座位表";
    if (/成績|分數|grade/i.test(t)) return "成績";
    if (/小考|測驗|考試|期中|期末|quiz|exam/i.test(t)) return "考試";
    if (/投影片|講義|slides?|ppt|簡報/i.test(t)) return "投影片";
    if (/練習|習題|作業|homework|exercise/i.test(t)) return "練習";
    return "";
  }
  // 依單元分組：單元號碼小到大；同單元內依日期新到舊；認不出單元的放「其他」
  function groupByUnit(items, getTitle, getDate) {
    const groups = new Map();
    items.forEach((it) => {
      const u = unitOf(getTitle(it));
      const key = u ? `${u.kind}|${String(u.num).padStart(3, "0")}` : "~其他";
      if (!groups.has(key)) groups.set(key, { label: unitLabel(u), unit: u, items: [] });
      groups.get(key).items.push(it);
    });
    const kindOrder = { 章: 1, 單元: 2, 講: 3, 週: 4, 課: 5, 回: 6 };
    return [...groups.entries()]
      .sort(([a, ga], [b, gb]) => {
        if (a === "~其他") return 1;
        if (b === "~其他") return -1;
        return (kindOrder[ga.unit.kind] - kindOrder[gb.unit.kind]) || ga.unit.num - gb.unit.num;
      })
      .map(([, g]) => {
        g.items.sort((x, y) => String(getDate(y) || "").localeCompare(String(getDate(x) || "")));
        return g;
      });
  }

  // 4) 取出頁面主要文字（給 AI 用）
  function extractMainText(doc, maxLen) {
    maxLen = maxLen || 12000;
    const grab = (el) => {
      // 在真實頁面上用 innerText（會保留換行、略過隱藏元素）
      if (el.isConnected && typeof el.innerText === "string" && el.innerText.trim()) {
        return el.innerText.replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
      }
      const clone = el.cloneNode(true);
      clone
        .querySelectorAll("script, style, noscript, nav, header, footer, svg, #eeai-root")
        .forEach((n) => n.remove());
      return (clone.innerText || clone.textContent || "")
        .replace(/[ \t]+/g, " ")
        .replace(/\n\s*\n+/g, "\n")
        .trim();
    };
    const main = doc.querySelector("#main, main, .main-content, #content, .content");
    let text = main ? grab(main) : "";
    if (text.length < 200) text = grab(doc.body);
    if (text.length > maxLen) text = text.slice(0, maxLen) + "\n…（內容過長，已截斷）";
    return text;
  }

  // 5) 匯出成 .ics 行事曆（Outlook / Google 日曆 / Apple 日曆都能匯入）
  function toICS(items) {
    const pad = (n) => String(n).padStart(2, "0");
    const fmt = (d) =>
      `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(
        d.getUTCMinutes()
      )}00Z`;
    const esc = (s) => String(s || "").replace(/([,;\\])/g, "\\$1").replace(/\n/g, "\\n");
    const now = fmt(new Date());
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NCU ee-class AI Helper//ZH-TW", "CALSCALE:GREGORIAN"];
    items.forEach((it, i) => {
      const isDeadline = !((it.source === "calendar" || it.source === "bulletin") && !/^(作業|截止)$/.test(it.type));
      const at = new Date(it.deadline);
      const start = isDeadline ? new Date(at.getTime() - 30 * 60000) : at;
      const end = isDeadline ? at : new Date(at.getTime() + 60 * 60000);
      lines.push(
        "BEGIN:VEVENT",
        `UID:eeai-${i}-${at.getTime()}@ncueeclass`,
        `DTSTAMP:${now}`,
        `DTSTART:${fmt(start)}`,
        `DTEND:${fmt(end)}`,
        `SUMMARY:${esc(`【${it.course}】${it.title}${isDeadline ? " 截止" : ""}`)}`,
        `DESCRIPTION:${esc(it.url || "")}`,
        "BEGIN:VALARM",
        "TRIGGER:-P1D",
        "ACTION:DISPLAY",
        `DESCRIPTION:${isDeadline ? "明天截止" : "明天要考試／活動"}`,
        "END:VALARM",
        "END:VEVENT"
      );
    });
    lines.push("END:VCALENDAR");
    return lines.join("\r\n");
  }

  root.EEParser = {
    extractCourses,
    extractDeadlines,
    extractLatestEvents,
    extractHomeworkList,
    extractBulletinList,
    extractBulletinContent,
    extractMaterials,
    unitOf,
    unitLabel,
    unitFolder,
    kindTag,
    groupByUnit,
    courseNameFromPage,
    courseNameFromBulletin,
    courseMetaFromPages,
    courseFolder,
    extractAttachments,
    findDownloadLink,
    extractSlideImages,
    extFromHeaders,
    isDownloadHref,
    smartName,
    shortCourse,
    safeName,
    parseDates,
    extractMainText,
    toICS,
    clean,
  };
})(typeof window !== "undefined" ? window : globalThis);
