// autofile.js — 使用者「自己點」ee-class 上的下載連結時，也自動存到課程資料夾。
// 在所有頁框執行（公告內文在彈出視窗的內嵌頁面裡），只監聽點擊，不加任何畫面。
(function () {
  "use strict";
  if (window.__eeaiAutofile) return;
  window.__eeaiAutofile = true;
  const P = window.EEParser;
  const ORIGIN = location.origin;
  const isFileLink = (a) => {
    const href = a.getAttribute("href") || "";
    return /\/filedownload\//i.test(href) || (P.isDownloadHref(href, location.href) && !/^(#|javascript:)/i.test(href));
  };

  // 這個頁框屬於哪門課：網址 /course/123…、麵包屑或內文裡的課程連結
  function courseIdHere() {
    let m = location.pathname.match(/^\/course\/(?:[a-zA-Z]+\/)?(\d+)/);
    if (m && !/^\/course\/(homework|exam|questionnaire|material)\//.test(location.pathname)) return m[1];
    const a = document.querySelector('.breadcrumb a[href^="/course/"], a[href^="/course/"]');
    m = a && (a.getAttribute("href") || "").match(/^\/course\/(\d+)\/?$/);
    if (m) return m[1];
    try {
      m = (window.top.location.pathname || "").match(/^\/course\/(?:bulletin\/)?(\d+)/);
      if (m) return m[1];
    } catch (e) {}
    m = (document.referrer || "").match(/\/course\/(?:bulletin\/)?(\d+)/);
    return m ? m[1] : "";
  }

  // 前後文標題（教材頁標題或公告標題），用來判斷單元
  function contextTitle() {
    const t = (document.title || "").split("|")[0].trim();
    const head = document.querySelector(".modal-title, h1, h2, .fs-page-title");
    return [head ? head.textContent : "", t].map(P.clean).filter(Boolean).join(" ");
  }

  async function getMeta(cid) {
    if (!cid) return null;
    const { courseMeta = {} } = await chrome.storage.local.get("courseMeta");
    if (courseMeta[cid] && courseMeta[cid].code) return courseMeta[cid];
    try {
      const get = async (p) => new DOMParser().parseFromString(await (await fetch(new URL(p, ORIGIN), { credentials: "include" })).text(), "text/html");
      const courseDoc = await get(`/course/${cid}`);
      const infoA = [...courseDoc.querySelectorAll("a[href]")].find((x) => /課程資訊/.test(x.textContent));
      const infoDoc = await get(infoA ? infoA.getAttribute("href") : `/course/info/${cid}`).catch(() => null);
      const meta = P.courseMetaFromPages(courseDoc, infoDoc);
      courseMeta[cid] = meta;
      await chrome.storage.local.set({ courseMeta });
      return meta;
    } catch (e) {
      return null;
    }
  }

  document.addEventListener(
    "click",
    (ev) => {
      const a = ev.target && ev.target.closest && ev.target.closest("a[href]");
      if (!a || !isFileLink(a)) return;
      const url = new URL(a.getAttribute("href"), location.href).href;
      const fileText = P.clean(a.textContent).replace(/\s*\([\d.]+\s*[KMG]?B\)\s*$/i, "");
      const ctx = contextTitle();
      const cid = courseIdHere();
      // 先送一個暫時的記號（避免下載太快開始），拿到課程資料後再補上資料夾
      chrome.runtime.sendMessage({ type: "autofilePending", url });
      (async () => {
        const { settings = {}, matUnitFolders } = await chrome.storage.local.get(["settings", "matUnitFolders"]);
        if (settings.autoFile === false) return chrome.runtime.sendMessage({ type: "autofileCancel", url });
        const meta = await getMeta(cid);
        const fallbackName = P.courseNameFromBulletin(document) || P.courseNameFromPage(document);
        if (!meta && !fallbackName) return chrome.runtime.sendMessage({ type: "autofileCancel", url });
        let folder = "ee-class/" + P.courseFolder(meta, fallbackName);
        if (matUnitFolders !== false) folder += "/" + P.unitFolder(`${fileText} ${ctx}`);
        chrome.runtime.sendMessage({ type: "autofile", url, folder });
      })();
    },
    true
  );
})();
