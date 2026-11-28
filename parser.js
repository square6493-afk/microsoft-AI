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
  // 課程名稱縮短（期限清單顯示用）
  function shortCourse(name) {
    let s = clean(name).replace(/[*＊]/g, "");
    const m = s.match(/^([^A-Za-z]+?)\s+[A-Za-z]/); // 「資料倉儲與商業智慧 Data Warehouse…」→ 中文部分
    if (m && /[一-鿿]/.test(m[1])) s = m[1];
    return safeName(s).slice(0, 30) || "未分類";
  }
  function safeName(s) {
    return clean(String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")).replace(/\.+$/, "");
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

  root.EEParser = {
    extractCourses,
    extractDeadlines,
    extractLatestEvents,
    extractHomeworkList,
    extractBulletinList,
    extractBulletinContent,
    courseNameFromPage,
    shortCourse,
    safeName,
    parseDates,
    extractMainText,
    clean,
  };
})(typeof window !== "undefined" ? window : globalThis);
