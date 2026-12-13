/**
 * MIA Lecture Fusion v4.1 — Multimodal PDF Slide Extractor
 * - Extracts text via PDF.js.
 * - Automatically detects BOTH:
 *   1. Scanned/image-only slides (< 45 chars), AND
 *   2. Hybrid medical slides (text + significant embedded MRI/X-ray/anatomy diagrams)
 *      by inspecting the PDF operator list and CTM rendered dimensions (ignoring tiny
 *      template logos and full-page decorative backgrounds).
 * - Renders detected visual slides to lightweight JPEG (max 960px, quality 0.72) so
 *   Gemini Vision reads text & diagrams accurately.
 * - Keeps ONE image representation per slide (base64 only) and destroys the PDF
 *   document after extraction to keep mobile RAM low.
 */
window.PdfParser = (() => {
  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  }

  const MIN_TEXT_LEN = 45;
  const MAX_RENDER_WIDTH = 960;
  const JPEG_QUALITY = 0.72;

  function throwIfAborted(signal) {
    if (signal && signal.aborted) {
      const err = new Error("تم إلغاء العملية.");
      err.name = "AbortError";
      throw err;
    }
  }

  function multiplyMatrix(m1, m2) {
    return [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
      m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
  }

  /**
   * Inspect a PDF operator list to detect whether the slide contains a significant
   * embedded image/diagram (e.g., MRI, X-ray, anatomical figure, chart) rather than
   * a small header/footer logo or a full-page decorative slide background.
   */
  function detectDiagramInOperatorList(opList, pageWidth, pageHeight, textLen, ops) {
    if (!opList || !Array.isArray(opList.fnArray) || !ops) return false;
    const pageArea = Math.max(1, pageWidth * pageHeight);
    const imgOps = new Set(
      [
        ops.paintImageXObject,
        ops.paintInlineImageXObject,
        ops.paintJpegXObject,
        ops.paintImageXObjectRepeat
      ].filter((v) => v !== undefined)
    );

    const stack = [];
    let ctm = [1, 0, 0, 1, 0, 0];

    for (let i = 0; i < opList.fnArray.length; i++) {
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i];

      if (fn === ops.save) {
        stack.push(ctm.slice());
      } else if (fn === ops.restore) {
        if (stack.length) ctm = stack.pop();
      } else if (fn === ops.transform && Array.isArray(args) && args.length === 6) {
        ctm = multiplyMatrix(ctm, args);
      } else if (imgOps.has(fn)) {
        const w = Math.hypot(ctm[0], ctm[1]);
        const h = Math.hypot(ctm[2], ctm[3]);
        const areaRatio = (w * h) / pageArea;
        const widthRatio = w / Math.max(1, pageWidth);
        const heightRatio = h / Math.max(1, pageHeight);

        // Ignore tiny template logos/icons (< 7% page area or too small in either dimension)
        const isLargeEnough = areaRatio >= 0.07 && widthRatio >= 0.18 && heightRatio >= 0.15;
        // Ignore full-page decorative template backgrounds on text-heavy slides
        const isFullPageBg = widthRatio >= 0.94 && heightRatio >= 0.94 && textLen >= 100;

        if (isLargeEnough && !isFullPageBg) {
          return true;
        }
      }
    }
    return false;
  }

  async function renderPageToJpegBase64(page) {
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(1.5, MAX_RENDER_WIDTH / Math.max(1, baseViewport.width));
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL("image/jpeg", JPEG_QUALITY);

    // Explicitly free canvas memory immediately (critical on mobile!)
    canvas.width = 0;
    canvas.height = 0;

    // Keep only the base64 payload; the data URL prefix is rebuilt at render time.
    return dataUrl.split(",")[1];
  }

  async function extractSlides(file, onProgress, signal) {
    if (!window.pdfjsLib) {
      throw new Error("مكتبة PDF.js لم يتم تحميلها. تأكد من الاتصال بالإنترنت.");
    }
    const arrayBuffer = await file.arrayBuffer();
    throwIfAborted(signal);
    const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
    const pdf = await loadingTask.promise;
    const total = pdf.numPages;
    const slides = [];
    let visionCount = 0;

    try {
      for (let i = 1; i <= total; i++) {
        throwIfAborted(signal);
        const page = await pdf.getPage(i);
        try {
          const textContent = await page.getTextContent();
          const lines = textContent.items
            .map((item) => item.str)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();

          let imageBase64 = null;
          let isVision = false;
          let visionReason = null;

          if (lines.length < MIN_TEXT_LEN) {
            visionReason = "scanned";
          } else {
            // Hybrid slide check: detect embedded medical diagrams / MRIs / charts
            try {
              const baseViewport = page.getViewport({ scale: 1 });
              const opList = await page.getOperatorList();
              if (
                detectDiagramInOperatorList(
                  opList,
                  baseViewport.width,
                  baseViewport.height,
                  lines.length,
                  pdfjsLib.OPS
                )
              ) {
                visionReason = "diagram";
              }
            } catch (opErr) {
              console.warn(`Operator list check skipped on slide ${i}:`, opErr);
            }
          }

          if (visionReason) {
            try {
              imageBase64 = await renderPageToJpegBase64(page);
              isVision = true;
              visionCount++;
            } catch (err) {
              if (err && err.name === "AbortError") throw err;
              console.warn(`Failed to render slide ${i} to JPEG:`, err);
              visionReason = null;
            }
          }

          slides.push({
            slide_number: i,
            raw_text: lines,
            is_vision: isVision,
            vision_reason: visionReason,
            image_base64: imageBase64
          });
        } finally {
          if (page.cleanup) page.cleanup();
        }
        if (onProgress) onProgress(i, total, visionCount);
      }
    } finally {
      // Release the parsed document + worker memory; slides already extracted.
      try { await pdf.destroy(); } catch (_) {}
      try { await loadingTask.destroy(); } catch (_) {}
    }

    return {
      fileName: file.name.replace(/\.pdf$/i, ""),
      totalSlides: total,
      visionSlides: visionCount,
      slides
    };
  }

  return { extractSlides, detectDiagramInOperatorList };
})();
