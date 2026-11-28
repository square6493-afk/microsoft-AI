// split.js — 把「一頁多張投影片」的講義 PDF 拆成一張一頁。
// 需要 lib/pdf.min.js + lib/pdf.worker.min.js（偵測版面）與 lib/pdf-lib.min.js（切頁）。
// 做法：裁切每頁的顯示範圍（MediaBox/CropBox），內容是向量、不重新壓縮，畫質不變，檔案也不會變大很多。
(function (root) {
  "use strict";

  // ---------- 1) 偵測版面 ----------
  // 把前幾頁縮小畫出來，看中間有沒有「分隔線」或「整條空白」：
  //   直的 1/2 處 → 2 欄；橫的 1/2 處 → 2 列；橫的 1/3、2/3 處 → 3 列。
  async function detectGrid(bytes) {
    const pdfjs = root.pdfjsLib;
    const doc = await pdfjs.getDocument({ data: bytes.slice(0), isEvalSupported: false }).promise;
    const n = Math.min(doc.numPages, 4);
    const votes = [];
    for (let i = 1; i <= n; i++) {
      const page = await doc.getPage(i);
      const vp0 = page.getViewport({ scale: 1 });
      const scale = 360 / Math.max(vp0.width, vp0.height);
      const vp = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      votes.push(gridFromImage(ctx.getImageData(0, 0, canvas.width, canvas.height)));
      page.cleanup();
    }
    await doc.destroy();
    // 多數頁一致才採用（避免一般投影片剛好中間空白而被切開）
    const key = (g) => g.rows + "x" + g.cols;
    const count = {};
    votes.forEach((g) => (count[key(g)] = (count[key(g)] || 0) + 1));
    const best = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
    const [rows, cols] = best[0].split("x").map(Number);
    const agree = best[1] / votes.length;
    if (rows * cols > 1 && agree >= 0.75) return { rows, cols, pages: votes.length };
    return { rows: 1, cols: 1, pages: votes.length };
  }

  function gridFromImage(img) {
    const { width: W, height: H, data } = img;
    const ink = (x, y) => {
      const i = (y * W + x) * 4;
      return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2] < 210 ? 1 : 0;
    };
    // 每一欄／列的「有墨水比例」（只看中間 90%，避開頁首頁尾）
    const colInk = (x) => {
      let s = 0, c = 0;
      for (let y = Math.floor(H * 0.05); y < H * 0.95; y++) (s += ink(x, y)), c++;
      return s / c;
    };
    const rowInk = (y) => {
      let s = 0, c = 0;
      for (let x = Math.floor(W * 0.05); x < W * 0.95; x++) (s += ink(x, y)), c++;
      return s / c;
    };
    const total = (() => {
      let s = 0;
      for (let y = 0; y < H; y += 3) for (let x = 0; x < W; x += 3) s += ink(x, y);
      return s / ((H / 3) * (W / 3));
    })();
    if (total < 0.01) return { rows: 1, cols: 1 }; // 幾乎空白頁

    // 在 frac 附近 ±4% 找「分隔」：
    //   (a) 一段夠寬的空白帶（連續空白 ≥ 1.5% 頁寬，避免把字與字之間的縫當成分隔）
    //   (b) 一條貫穿的細線（很黑、兩側明顯較淡）
    const sepAt = (frac, len, fn) => {
      const c = Math.round(frac * len), r = Math.max(3, Math.round(len * 0.04));
      const need = Math.max(4, Math.round(len * 0.015));
      let run = 0;
      for (let p = c - r; p <= c + r; p++) {
        if (p < 5 || p > len - 6) continue;
        const v = fn(p);
        if (v > 0.85 && Math.max(fn(p - 4), fn(p + 4)) < v - 0.5) return true;
        run = v < 0.01 ? run + 1 : 0;
        if (run >= need) return true;
      }
      return false;
    };
    // 分隔兩側都要有內容
    const sideHasInk = (fromFrac, toFrac, axis) => {
      let s = 0, c = 0;
      if (axis === "x") {
        for (let x = Math.floor(fromFrac * W); x < toFrac * W; x += 2)
          for (let y = 0; y < H; y += 3) (s += ink(x, y)), c++;
      } else {
        for (let y = Math.floor(fromFrac * H); y < toFrac * H; y += 2)
          for (let x = 0; x < W; x += 3) (s += ink(x, y)), c++;
      }
      return c && s / c > 0.004;
    };

    let cols = 1, rows = 1;
    if (sepAt(0.5, W, colInk) && sideHasInk(0.05, 0.45, "x") && sideHasInk(0.55, 0.95, "x")) cols = 2;
    if (cols === 2) {
      if (sepAt(1 / 3, H, rowInk) && sepAt(2 / 3, H, rowInk) && H > W) rows = 3; // 直式六合一
      else if (sepAt(0.5, H, rowInk) && sideHasInk(0.05, 0.45, "y") && sideHasInk(0.55, 0.95, "y")) rows = 2;
    }
    // 自動模式只接受「至少 2×2 的格子」，一般投影片、雙欄文件都不會被切
    if (rows < 2) return { rows: 1, cols: 1 };
    return { rows, cols };
  }

  // ---------- 2) 切頁 ----------
  // 視覺座標 (u,v)（左上為 0、往右往下增加）轉成 PDF 使用者座標 (s,t)（左下為 0），考慮頁面旋轉
  function toUser(u, v, rot) {
    switch (((rot % 360) + 360) % 360) {
      case 90: return [v, u];
      case 180: return [1 - u, v];
      case 270: return [1 - v, 1 - u];
      default: return [u, 1 - v];
    }
  }

  async function splitPdf(bytes, rows, cols, order) {
    const { PDFDocument, PDFPage } = root.PDFLib;
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    const out = await PDFDocument.create();
    const copied = await out.copyPages(src, src.getPageIndices()); // 一次複製，共用的圖片只會存一份
    for (const base of copied) {
      const box = base.getMediaBox();
      const rot = base.getRotation().angle || 0;
      const cells = [];
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) cells.push([r, c]);
      if (order === "vertical") cells.sort((a, b) => a[1] - b[1] || a[0] - b[0]); // 1 3 / 2 4
      cells.forEach(([r, c], k) => {
        const [s1, t1] = toUser(c / cols, r / rows, rot);
        const [s2, t2] = toUser((c + 1) / cols, (r + 1) / rows, rot);
        const x = box.x + Math.min(s1, s2) * box.width;
        const y = box.y + Math.min(t1, t2) * box.height;
        const w = Math.abs(s2 - s1) * box.width;
        const h = Math.abs(t2 - t1) * box.height;
        let page = base;
        if (k > 0) {
          // 複製頁面設定但共用內容與圖片 → 檔案不會變成好幾倍大
          const node = base.node.clone(out.context);
          const ref = out.context.register(node);
          page = PDFPage.of(node, ref, out);
        }
        page.setMediaBox(x, y, w, h);
        page.setCropBox(x, y, w, h);
        page.node.delete(root.PDFLib.PDFName.of("TrimBox"));
        page.node.delete(root.PDFLib.PDFName.of("BleedBox"));
        page.node.delete(root.PDFLib.PDFName.of("ArtBox"));
        out.addPage(page);
      });
    }
    return out.save({ useObjectStreams: true });
  }

  root.EESplit = { detectGrid, splitPdf, gridFromImage };
})(typeof window !== "undefined" ? window : globalThis);
