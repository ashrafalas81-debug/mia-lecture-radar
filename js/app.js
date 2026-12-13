/**
 * MIA Lecture Fusion v5.4 — Main UI Controller
 * Default: Verbatim First-Person Organized Study PDF (Audio-Only or Audio + Optional PDF)
 * Optional: Slide Fusion + Exam-Night Radar (PDF + Audio)
 * Engine: Gemini Transcribe 1 + Smart 3-Tier Parallel Router (Free -> Paid -> OpenRouter)
 */
(() => {
  const $ = (id) => document.getElementById(id);

  const STORAGE_KEY = "mia_fusion_settings_v5";
  const LEGACY_STORAGE_KEY = "mia_fusion_settings_v2";
  let settings = loadSettings();
  let outputMode = "verbatim_notes"; // "verbatim_notes" (default) | "slide_fusion"
  let pdfFile = null;
  let audioFile = null;
  let audioObjectUrl = null;
  let currentResult = null;
  let activeFilter = "all";
  let abortController = null;
  let isRunning = false;
  let isDemo = false;
  let mcqState = { answered: 0, correct: 0 };
  let savedState = null;

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved && typeof saved === "object") {
        return {
          googleFreeKey: saved.googleFreeKey || "",
          googlePaidKey: saved.googlePaidKey || "",
          openRouterKey: saved.openRouterKey || "",
          fusionModel: saved.fusionModel || GeminiClient.DEFAULT_MODEL,
          customVocab: saved.customVocab || ""
        };
      }
      const legacy = JSON.parse(localStorage.getItem(LEGACY_STORAGE_KEY) || "{}");
      return {
        googleFreeKey: legacy.apiKey1 || "",
        googlePaidKey: legacy.apiKey2 || "",
        openRouterKey: "",
        fusionModel: GeminiClient.DEFAULT_MODEL,
        customVocab: legacy.customVocab || ""
      };
    } catch {
      return {
        googleFreeKey: "",
        googlePaidKey: "",
        openRouterKey: "",
        fusionModel: GeminiClient.DEFAULT_MODEL,
        customVocab: ""
      };
    }
  }

  function saveSettings() {
    settings.googleFreeKey = $("apiKeyFree").value.trim();
    settings.googlePaidKey = $("apiKeyPaid").value.trim();
    settings.openRouterKey = $("apiKeyOpenRouter").value.trim();
    settings.fusionModel = $("fusionModel").value || GeminiClient.DEFAULT_MODEL;
    settings.customVocab = $("customVocab").value.trim();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    updateKeyStatusUI();
  }

  function getKeyConfig() {
    return {
      googleFreeKey: settings.googleFreeKey,
      googlePaidKey: settings.googlePaidKey,
      openRouterKey: settings.openRouterKey
    };
  }

  function getActiveTierCounts() {
    const hasFree = settings.googleFreeKey.trim().length > 10;
    const hasPaid = settings.googlePaidKey.trim().length > 10;
    const hasOr = settings.openRouterKey.trim().length > 10;
    const total = (hasFree ? 1 : 0) + (hasPaid ? 1 : 0) + (hasOr ? 1 : 0);
    const hasGoogle = hasFree || hasPaid;
    return { hasFree, hasPaid, hasOr, hasGoogle, total };
  }

  function updateKeyStatusUI() {
    const { hasFree, hasPaid, hasOr, total } = getActiveTierCounts();
    const dot = $("keyStatusDot");
    const txt = $("keyStatusText");
    dot.className = "status-dot";
    const labels = [];
    if (hasFree) labels.push("Free");
    if (hasPaid) labels.push("Paid");
    if (hasOr) labels.push("OR");

    if (total === 3) {
      dot.classList.add("dual");
      txt.textContent = "3/3 ذكي (Free→Paid→OR)";
    } else if (total === 2) {
      dot.classList.add("dual");
      txt.textContent = `2/3 (${labels.join("→")})`;
    } else if (total === 1) {
      dot.classList.add("ok");
      txt.textContent = `1/3 (${labels[0]})`;
    } else {
      txt.textContent = "أضف المفاتيح (0/3)";
    }
  }

  function setOutputMode(mode) {
    outputMode = mode === "slide_fusion" ? "slide_fusion" : "verbatim_notes";
    const isVerbatim = outputMode === "verbatim_notes";
    $("modeVerbatimBtn").classList.toggle("active", isVerbatim);
    $("modeVerbatimBtn").setAttribute("aria-pressed", String(isVerbatim));
    $("modeFusionBtn").classList.toggle("active", !isVerbatim);
    $("modeFusionBtn").setAttribute("aria-pressed", String(!isVerbatim));

    $("pdfTitle").textContent = isVerbatim
      ? "ملف السلايدات PDF (اختياري)"
      : "ملف السلايدات PDF (مطلوب لوضع الدمج)";
    if (!pdfFile) {
      $("pdfInfo").textContent = isVerbatim
        ? "في وضع التفريغ: اختياري (بيسحب منه المصطلحات الطبية تلقائياً لضبط الإملاء)"
        : "يدعم السلايدات النصية والمصوّرة والرسومات الطبية (Vision تلقائي)";
    }

    $("filterChatterWrap").hidden = !isVerbatim;
    $("includeMcqsCheck").checked = !isVerbatim;

    $("startBtn").textContent = isVerbatim
      ? "ابدأ التفريغ المنظّم على لسان الدكتور"
      : "ابدأ دمج السلايدات واستخراج رادار التريكات";

    showError("");
    updateStartBtn();
  }

  $("modeVerbatimBtn").addEventListener("click", () => setOutputMode("verbatim_notes"));
  $("modeFusionBtn").addEventListener("click", () => setOutputMode("slide_fusion"));

  function showStage(stageId) {
    ["stageUpload", "stageProcessing", "stageResults"].forEach((id) => {
      $(id).hidden = id !== stageId;
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  let lastAudioDurationSec = null;
  function updateCostEstimate(durationSec) {
    if (durationSec !== undefined) lastAudioDurationSec = durationSec;
    const box = $("costEstimateNotice");
    if (!audioFile) {
      box.hidden = true;
      return;
    }
    const { hasFree } = getActiveTierCounts();
    const est = GeminiClient.estimateRunCost({
      durationSec: lastAudioDurationSec,
      audioSizeBytes: audioFile.size,
      pdfPages: pdfFile ? 30 : 0,
      mode: outputMode,
      model: settings.fusionModel || GeminiClient.DEFAULT_MODEL,
      hasFreeKey: hasFree
    });
    const priceLabel = est.freeTierCovered
      ? `$0.00 على Google Free (ولو اتحوّل للمدفوع ~$${est.paidEstUsd.toFixed(3)})`
      : `~$${est.paidEstUsd.toFixed(3)} تقريباً`;
    $("costEstimateText").textContent =
      `💰 التقدير المبدئي: ~${est.estMinutes} دقيقة · ~${est.estTokensK}K توكن · التكلفة: ${priceLabel}`;
    box.hidden = false;
  }

  function updateStartBtn() {
    const ready = outputMode === "verbatim_notes" ? !!audioFile : !!(pdfFile && audioFile);
    $("startBtn").disabled = isRunning || !ready;
    $("demoBtn").disabled = isRunning;
    $("importJsonBtn").disabled = isRunning;
    updateCostEstimate();
  }

  function throwIfAborted(signal) {
    if (signal && signal.aborted) {
      const err = new Error("تم إلغاء العملية.");
      err.name = "AbortError";
      throw err;
    }
  }

  function showError(msg) {
    const el = $("uploadError");
    if (!msg) {
      el.hidden = true;
      el.textContent = "";
    } else {
      el.textContent = msg;
      el.hidden = false;
    }
  }

  // PERSISTENCE (IndexedDB): paid work survives a page refresh.
  const MAX_PERSISTED_IMAGE_CHARS = 4000000;

  function slidesForStorage(slidesData) {
    if (!slidesData) return { imagesOmitted: false, slidesData: null };
    const slides = slidesData.slides || [];
    const imageChars = slides.reduce((sum, s) => sum + (s.image_base64 ? s.image_base64.length : 0), 0);
    const imagesOmitted = imageChars > MAX_PERSISTED_IMAGE_CHARS;
    return {
      imagesOmitted,
      slidesData: {
        fileName: slidesData.fileName,
        totalSlides: slidesData.totalSlides,
        visionSlides: slidesData.visionSlides,
        slides: slides.map((s) => ({
          slide_number: s.slide_number,
          raw_text: s.raw_text || "",
          is_vision: !!s.is_vision,
          vision_reason: s.vision_reason || null,
          image_base64: imagesOmitted ? null : (s.image_base64 || null)
        }))
      }
    };
  }

  function mergedForStorage(mergedSlides) {
    return (mergedSlides || []).map((s) => {
      const copy = { ...s };
      delete copy.image_base64;
      return copy;
    });
  }

  function attachOriginalSlides(mergedSlides, slidesData) {
    if (!slidesData || !slidesData.slides) return;
    const origMap = new Map(slidesData.slides.map((s) => [s.slide_number, s]));
    (mergedSlides || []).forEach((s) => {
      const orig = origMap.get(s.slide_number);
      if (orig) {
        s.raw_text = orig.raw_text || "";
        s.is_vision = orig.is_vision;
        s.vision_reason = orig.vision_reason || null;
        s.image_base64 = orig.image_base64 || null;
      }
    });
  }

  async function persistPipeline(patch) {
    savedState = { ...(savedState || {}), ...patch, version: 5, savedAt: Date.now() };
    try {
      await window.LectureStore.save(savedState);
      refreshTranscriptButton();
      return true;
    } catch (err) {
      console.warn("تعذر حفظ تقدم المحاضرة محليًا:", err);
      showError("⚠️ تعذر حفظ التقدم على هذا الجهاز (مساحة التخزين المحلية). المعالجة هتكمل عادي، بس تحديث الصفحة ممكن يضيّع الشغل.");
      return false;
    }
  }

  async function clearSavedState() {
    savedState = null;
    $("restoreBanner").hidden = true;
    $("restoredNotice").hidden = true;
    try {
      await window.LectureStore.clear();
    } catch (err) {
      console.warn("تعذر حذف الشغل المحفوظ محليًا:", err);
    }
    setTranscriptButtonVisible(false);
  }

  function savedAtText(ts) {
    if (!ts) return "";
    try {
      return ` (اتحفظ ${new Date(ts).toLocaleString("ar-EG")})`;
    } catch {
      return "";
    }
  }

  function imagesOmittedNote() {
    return savedState && savedState.imagesOmitted
      ? " ملحوظة: صور السلايدات المصوّرة لم تُحفظ لكبر حجمها، فالاستكمال هيعتمد على نصها المستخرج بس."
      : "";
  }

  function showResumeBanner(title) {
    const modeLabel = (savedState && savedState.mode === "slide_fusion") ? "الدمج" : "التنسيق";
    $("restoreBannerText").textContent =
      `♻️ فيه محاضرة محفوظة («${title || (savedState && savedState.lectureTitle) || "المحاضرة"}»)${savedAtText(savedState && savedState.savedAt)}: التفريغ الصوتي خلص واتحفظ، ` +
      `وتقدر تستكمل ${modeLabel} من غير ما تعيد التفريغ تاني.` + imagesOmittedNote();
    $("resumeSavedBtn").textContent = `استكمال ${modeLabel} من التفريغ المحفوظ`;
    $("resumeSavedBtn").hidden = false;
    $("restoreBanner").hidden = false;
  }

  async function restoreSavedState() {
    let state = null;
    try {
      state = await window.LectureStore.load();
    } catch (err) {
      console.warn("تعذر قراءة الشغل المحفوظ محليًا:", err);
      return;
    }
    if (!state) return;
    savedState = state;
    const title = state.lectureTitle || (state.slidesData && state.slidesData.fileName) || "المحاضرة";

    // Restore completed Verbatim Notes
    if (state.mode === "verbatim_notes" && Array.isArray(state.sections) && state.sections.length) {
      isDemo = false;
      currentResult = {
        mode: "verbatim_notes",
        lecture_title: title,
        sections: state.sections,
        mcqs: Array.isArray(state.mcqs) ? state.mcqs : [],
        fellBackToFlash: !!state.fellBackToFlash
      };
      renderVerbatimResults(currentResult, false);
      const notice = $("restoredNotice");
      notice.textContent =
        `♻️ ده تفريغ مسترجع من حفظ سابق${savedAtText(state.savedAt)} — لتشغيل أزرار التوقيت الصوتي، اضغط «🔊 ربط ملف الصوت» بالأعلى.`;
      notice.hidden = false;
      showStage("stageResults");
      return;
    }

    // Restore completed Slide Fusion
    if (Array.isArray(state.mergedSlides) && state.mergedSlides.length) {
      isDemo = false;
      currentResult = {
        mode: "slide_fusion",
        lecture_title: title,
        summary_line: state.summary_line || "",
        slides: state.mergedSlides,
        missingSlides: state.missingSlides || [],
        mcqs: Array.isArray(state.mcqs) ? state.mcqs : [],
        fellBackToFlash: !!state.fellBackToFlash
      };
      attachOriginalSlides(currentResult.slides, state.slidesData);
      renderResults(currentResult, false);
      const notice = $("restoredNotice");
      notice.textContent =
        `♻️ ده شغل مسترجع من حفظ سابق${savedAtText(state.savedAt)} — لم يتم إعادة التفريغ. ` +
        `لتشغيل أزرار التوقيت الصوتي، اضغط «🔊 ربط ملف الصوت» بالأعلى.` + imagesOmittedNote();
      notice.hidden = false;
      showStage("stageResults");
      return;
    }

    if (state.transcript) {
      showResumeBanner(title);
      return;
    }

    if (state.slidesData) {
      $("restoreBannerText").textContent =
        `♻️ فيه سلايدات محفوظة («${title}»)${savedAtText(state.savedAt)} لكن التفريغ الصوتي ماكملش، فابدأ المعالجة من جديد.`;
      $("resumeSavedBtn").hidden = true;
      $("restoreBanner").hidden = false;
    }
  }

  // FILE HANDLERS
  function attachAudioElement(file) {
    if (audioObjectUrl) URL.revokeObjectURL(audioObjectUrl);
    audioObjectUrl = URL.createObjectURL(file);
    $("audioEl").src = audioObjectUrl;
    $("audioFileName").textContent = file.name;
  }

  function handlePdfSelect(file) {
    if (!file) return;
    pdfFile = file;
    $("pdfDropzone").classList.add("ready");
    $("pdfInfo").textContent = `${file.name} (${AudioCompressor.formatBytes(file.size)})`;
    showError("");
    updateStartBtn();
  }

  function handleAudioSelect(file) {
    if (!file) return;
    audioFile = file;
    $("audioDropzone").classList.add("ready");
    $("audioInfo").textContent = `${file.name} (${AudioCompressor.formatBytes(file.size)})`;
    attachAudioElement(file);

    const notice = $("compressionNotice");
    notice.hidden = true;
    AudioCompressor.getMediaDuration(file).then((durationSec) => {
      if (audioFile !== file) return;
      const durLabel = durationSec ? ` (${AudioCompressor.formatTime(durationSec)})` : "";
      const willCompress =
        file.size > AudioCompressor.COMPRESS_THRESHOLD_BYTES &&
        file.size <= AudioCompressor.SAFE_DECODE_LIMIT_BYTES &&
        (durationSec === null || durationSec <= AudioCompressor.SAFE_DECODE_MAX_SECONDS);
      if (willCompress) {
        $("compressionBadgeText").textContent =
          `⚡ ضغط ذكي تلقائي${durLabel} (${AudioCompressor.formatBytes(file.size)}): هيتصغّر 4–6 أضعاف (MP3 24kbps) قبل الرفع لسرعة صاروخية.`;
        notice.hidden = false;
      } else if (file.size > AudioCompressor.SPLIT_THRESHOLD_BYTES && AudioCompressor.canZeroRamSplit(file)) {
        const estParts = Math.max(2, Math.round(file.size / AudioCompressor.TARGET_PART_BYTES));
        const estPartSize = AudioCompressor.formatBytes(Math.round(file.size / estParts));
        $("compressionBadgeText").textContent =
          `✂️ قص ذكي تلقائي${durLabel} (${AudioCompressor.formatBytes(file.size)}): هيتقسّم لـ ${estParts} أجزاء (~${estPartSize}/جزء) بدون سحب رامات للرفع والتفريغ بالتوازي!`;
        notice.hidden = false;
      } else if (file.size > AudioCompressor.SAFE_DECODE_LIMIT_BYTES || (durationSec && durationSec > AudioCompressor.SAFE_DECODE_MAX_SECONDS)) {
        $("compressionBadgeText").textContent =
          `⚡ تسجيل طويل${durLabel} (${AudioCompressor.formatBytes(file.size)}): رفع مقسّم 8 MB مع مهلة وإعادة محاولة تلقائية + تفريغ بطلب واحد عبر Gemini Transcribe 1.`;
        notice.hidden = false;
      }
      updateCostEstimate(durationSec);
    });

    showError("");
    updateStartBtn();
  }

  $("pdfInput").addEventListener("change", (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    handlePdfSelect(file);
  });
  $("audioInput").addEventListener("change", (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    handleAudioSelect(file);
  });

  [
    { el: $("pdfDropzone"), cb: handlePdfSelect },
    { el: $("audioDropzone"), cb: handleAudioSelect }
  ].forEach(({ el, cb }) => {
    el.addEventListener("dragover", (e) => { e.preventDefault(); el.classList.add("dragover"); });
    el.addEventListener("dragleave", () => el.classList.remove("dragover"));
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      el.classList.remove("dragover");
      if (e.dataTransfer.files[0]) cb(e.dataTransfer.files[0]);
    });
  });

  // RE-ATTACH LOCAL AUDIO FILE ON RESTORED / IMPORTED LECTURES
  $("reattachAudioBtn").addEventListener("click", () => {
    $("reattachAudioInput").click();
  });
  $("reattachAudioInput").addEventListener("change", (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    audioFile = file;
    attachAudioElement(file);
    $("audioDock").hidden = false;
    $("reattachAudioBtn").hidden = true;
    const notice = $("restoredNotice");
    if (!notice.hidden) {
      notice.textContent = `🔊 تم ربط ملف الصوت («${file.name}») بنجاح — أزرار التوقيت الصوتي شغالة الآن.`;
    }
  });

  // EXPORT / IMPORT LECTURE JSON (supports both verbatim_notes and slide_fusion)
  $("exportJsonBtn").addEventListener("click", () => {
    if (!currentResult) return;
    const isVerbatim = currentResult.mode === "verbatim_notes";
    const payload = isVerbatim
      ? {
          format: "mia-lecture-fusion-v5.4",
          mode: "verbatim_notes",
          exportedAt: new Date().toISOString(),
          lecture_title: currentResult.lecture_title || "المحاضرة",
          fellBackToFlash: !!currentResult.fellBackToFlash,
          sections: currentResult.sections || [],
          mcqs: Array.isArray(currentResult.mcqs) ? currentResult.mcqs : []
        }
      : {
          format: "mia-lecture-fusion-v5.4",
          mode: "slide_fusion",
          exportedAt: new Date().toISOString(),
          lecture_title: currentResult.lecture_title || "المحاضرة",
          summary_line: currentResult.summary_line || "",
          missingSlides: currentResult.missingSlides || [],
          fellBackToFlash: !!currentResult.fellBackToFlash,
          slides: (currentResult.slides || []).map((s) => ({
            slide_number: s.slide_number,
            title: s.title || "",
            skipped: !!s.skipped,
            timestamp_sec: s.timestamp_sec || 0,
            timestamp_label: s.timestamp_label || "",
            emphasis_level: s.emphasis_level || "none",
            radar_flags: Array.isArray(s.radar_flags) ? s.radar_flags : [],
            doctor_explanation: s.doctor_explanation || "",
            raw_text: s.raw_text || "",
            is_vision: !!s.is_vision,
            vision_reason: s.vision_reason || null
          })),
          mcqs: Array.isArray(currentResult.mcqs) ? currentResult.mcqs : []
        };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = (currentResult.lecture_title || "MIA_Lecture")
      .replace(/[\\/:*?"<>|]/g, "_")
      .slice(0, 80);
    a.href = url;
    a.download = `${safeName}_MIA_${isVerbatim ? "Notes" : "Fusion"}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $("importJsonBtn").addEventListener("click", () => {
    if (isRunning) return;
    $("importJsonInput").click();
  });
  $("importJsonInput").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      $("audioEl").pause();
      isDemo = false;

      if (data && data.mode === "verbatim_notes" && Array.isArray(data.sections) && data.sections.length) {
        currentResult = {
          mode: "verbatim_notes",
          lecture_title: data.lecture_title || file.name.replace(/\.json$/i, ""),
          sections: data.sections,
          mcqs: Array.isArray(data.mcqs) ? data.mcqs : [],
          fellBackToFlash: !!data.fellBackToFlash
        };
        renderVerbatimResults(currentResult, false);
      } else if (data && Array.isArray(data.slides) && data.slides.length) {
        currentResult = {
          mode: "slide_fusion",
          lecture_title: data.lecture_title || file.name.replace(/\.json$/i, ""),
          summary_line: data.summary_line || "",
          slides: data.slides,
          missingSlides: Array.isArray(data.missingSlides) ? data.missingSlides : [],
          mcqs: Array.isArray(data.mcqs) ? data.mcqs : [],
          fellBackToFlash: !!data.fellBackToFlash
        };
        renderResults(currentResult, false);
      } else {
        throw new Error("ملف JSON غير صالح أو فارغ.");
      }

      const notice = $("restoredNotice");
      notice.textContent =
        `📂 تم فتح المحاضرة المحفوظة («${currentResult.lecture_title}»). لتشغيل أزرار التوقيت الصوتي، اضغط «🔊 ربط ملف الصوت» بالأعلى.`;
      notice.hidden = false;
      showError("");
      showStage("stageResults");
    } catch (err) {
      showError(`تعذر فتح ملف المحاضرة: ${(err && err.message) || "تأكد إنه ملف JSON صادر من MIA Lecture Fusion."}`);
    }
  });

  // SETTINGS MODAL
  function openSettings() {
    $("apiKeyFree").value = settings.googleFreeKey;
    $("apiKeyPaid").value = settings.googlePaidKey;
    $("apiKeyOpenRouter").value = settings.openRouterKey;
    $("fusionModel").value = settings.fusionModel || GeminiClient.DEFAULT_MODEL;
    $("customVocab").value = settings.customVocab;
    $("statusKeyFree").textContent = "";
    $("statusKeyPaid").textContent = "";
    $("statusKeyOpenRouter").textContent = "";
    $("settingsModal").hidden = false;
  }

  function closeSettings() { $("settingsModal").hidden = true; }

  $("openSettingsBtn").addEventListener("click", openSettings);
  $("closeSettingsBtn").addEventListener("click", closeSettings);
  $("settingsModal").addEventListener("click", (e) => { if (e.target === $("settingsModal")) closeSettings(); });
  $("saveSettingsBtn").addEventListener("click", () => { saveSettings(); closeSettings(); });

  document.querySelectorAll(".btn-eye").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = $(btn.dataset.target);
      const isPass = target.type === "password";
      target.type = isPass ? "text" : "password";
      btn.textContent = isPass ? "إخفاء" : "إظهار";
    });
  });

  $("testKeysBtn").addEventListener("click", async () => {
    const kFree = $("apiKeyFree").value.trim();
    const kPaid = $("apiKeyPaid").value.trim();
    const kOr = $("apiKeyOpenRouter").value.trim();
    const sFree = $("statusKeyFree");
    const sPaid = $("statusKeyPaid");
    const sOr = $("statusKeyOpenRouter");

    $("testKeysBtn").disabled = true;
    $("testKeysBtn").textContent = "جاري الاختبار...";
    let anyKeyOk = false;

    const checks = [
      { key: kFree, el: sFree, provider: "google", emptyMsg: "اختياري إذا أدخلت المفتاح المدفوع" },
      { key: kPaid, el: sPaid, provider: "google", emptyMsg: "اختياري — للتبديل التلقائي والتوازي" },
      { key: kOr, el: sOr, provider: "openrouter", emptyMsg: "اختياري — احتياطي وتوازي للتنسيق والدمج" }
    ];

    await Promise.all(checks.map(async ({ key, el, provider, emptyMsg }) => {
      if (!key) {
        el.className = "field-status";
        el.textContent = emptyMsg;
        return;
      }
      el.className = "field-status";
      el.textContent = "جاري الفحص...";
      const res = await GeminiClient.testProviderKey(provider, key);
      el.className = "field-status " + (res.ok ? "ok" : "err");
      el.textContent = res.message;
      if (res.ok) anyKeyOk = true;
    }));

    if (anyKeyOk) saveSettings();
    $("testKeysBtn").disabled = false;
    $("testKeysBtn").textContent = "اختبار الـ 3 مفاتيح";
  });

  // PROCESSING PIPELINE
  function setStepState(stepName, state) {
    const li = document.querySelector(`#stepList li[data-step="${stepName}"]`);
    if (!li) return;
    li.className = state;
    const ic = li.querySelector(".step-ic");
    ic.textContent = state === "done" ? "✓" : state === "active" ? "●" : "○";
  }

  function configureStepLabels(mode, hasPdf, includeMcqs) {
    if (mode === "verbatim_notes") {
      $("stepPdfLabel").textContent = hasPdf
        ? "استخراج المصطلحات الطبية تلقائياً من الـ PDF (اختياري)"
        : "وضع الصوت فقط — بدون PDF (جاهز فوراً)";
      $("stepFuseLabel").textContent = "تنسيق المحاضرة على لسان الدكتور بالتوازي الذكي (3 مفاتيح)";
      $("stepMcqsLabel").textContent = includeMcqs
        ? "توليد بنك أسئلة ليلة الامتحان (MCQs)"
        : "تخطي الأسئلة (مغلق في وضع PDF النظيف)";
    } else {
      $("stepPdfLabel").textContent = "استخراج السلايدات + فحص الصور والرسومات الطبية (Vision)";
      $("stepFuseLabel").textContent = "دمج السلايدات بالتوازي الذكي + رادار التريكات";
      $("stepMcqsLabel").textContent = includeMcqs
        ? "توليد بنك أسئلة ليلة الامتحان (MCQs)"
        : "تخطي بنك الأسئلة";
    }
  }

  function setProgress(pct, detail) {
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    $("procPercent").textContent = `${clamped}%`;
    $("procBar").style.width = `${clamped}%`;
    if (detail) $("procDetail").textContent = detail;
  }

  function formatTierStats(stats) {
    if (!stats) return "";
    const parts = [];
    if (stats.google_free) parts.push(`Free: ${stats.google_free}`);
    if (stats.google_paid) parts.push(`Paid: ${stats.google_paid}`);
    if (stats.openrouter) parts.push(`OpenRouter: ${stats.openrouter}`);
    return parts.length ? ` · 🚀 التوجيه الذكي (${parts.join(" | ")})` : "";
  }

  function beginProcessing() {
    isRunning = true;
    isDemo = false;
    updateStartBtn();
    showError("");
    showStage("stageProcessing");
    ["pdf", "compress", "transcribe", "fuse", "mcqs"].forEach((s) => setStepState(s, ""));
    $("procStats").hidden = true;
    const cancelBtn = $("cancelProcBtn");
    cancelBtn.disabled = false;
    cancelBtn.textContent = "إلغاء العملية";
    abortController = new AbortController();
    return abortController.signal;
  }

  function handlePipelineError(err, signal) {
    if ((err && err.name === "AbortError") || (signal && signal.aborted)) {
      showStage("stageUpload");
      if (savedState && savedState.transcript && !((savedState.mergedSlides || []).length || (savedState.sections || []).length)) {
        showResumeBanner();
      }
      return;
    }
    console.error(err);
    showStage("stageUpload");
    if (savedState && savedState.transcript && !((savedState.mergedSlides || []).length || (savedState.sections || []).length)) {
      showResumeBanner();
    }
    showError(`حدث خطأ أثناء المعالجة: ${(err && err.message) || "خطأ غير معروف"}`);
  }

  function endProcessing() {
    isRunning = false;
    abortController = null;
    updateStartBtn();
  }

  // Finish pipeline from a ready transcript (supports BOTH verbatim_notes and slide_fusion)
  async function finishFromTranscript(mode, lectureTitle, slidesData, fullTranscript, router, signal, opts) {
    const {
      resumed = false,
      hasRealAudio = true,
      fellBackToFlash = false,
      filterChatter = true,
      includeMcqs = false,
      preformattedSections = null
    } = opts || {};
    const fusionModel = settings.fusionModel || GeminiClient.DEFAULT_MODEL;

    if (mode === "verbatim_notes") {
      let sections;
      if (Array.isArray(preformattedSections) && preformattedSections.length) {
        sections = preformattedSections;
        setStepState("fuse", "done");
        setProgress(90, "⚡ تم التنسيق مباشرة في مرحلة واحدة (Single-Pass)!");
      } else {
        setStepState("fuse", "active");
        setProgress(66, "جاري تنسيق المحاضرة على لسان الدكتور بالتوازي الذكي...");
        const fmtResult = await GeminiClient.formatTranscriptVerbatimBatched(
          fullTranscript,
          { router, fusionModel, filterChatter, lectureName: lectureTitle },
          (done, total, stats) => {
            setProgress(66 + (done / total) * 24, `تنسيق الجزء ${done} من ${total}${formatTierStats(stats)}...`);
          },
          signal
        );
        throwIfAborted(signal);
        sections = fmtResult.sections || [];
        setStepState("fuse", "done");
      }

      await persistPipeline({
        mode: "verbatim_notes",
        stage: "formatted",
        lectureTitle,
        sections,
        fellBackToFlash,
        mcqs: []
      });

      let mcqs = [];
      let mcqWarning = "";
      if (includeMcqs) {
        setStepState("mcqs", "active");
        setProgress(92, "جاري توليد بنك أسئلة ليلة الامتحان (MCQs)...");
        try {
          const mcqRes = await GeminiClient.generateMcqsFromVerbatim(lectureTitle, sections, { router, fusionModel }, signal);
          mcqs = Array.isArray(mcqRes.mcqs) ? mcqRes.mcqs : [];
          if (!mcqs.length) mcqWarning = "تعذر استخراج أسئلة MCQ من النص.";
        } catch (mcqErr) {
          if (mcqErr && mcqErr.name === "AbortError") throw mcqErr;
          console.warn("MCQ step warning:", mcqErr);
          mcqWarning = (mcqErr && mcqErr.message) || "خطأ غير متوقع أثناء توليد الأسئلة";
        }
      }
      throwIfAborted(signal);
      setStepState("mcqs", "done");
      setProgress(100, "تم تجهيز PDF المذاكرة بنجاح!");

      currentResult = {
        mode: "verbatim_notes",
        lecture_title: lectureTitle,
        sections,
        mcqs,
        fellBackToFlash,
        tierStats: { ...router.stats },
        actualCost: GeminiClient.computeActualCostSummary(router.usage, fusionModel),
        mcqWarning
      };

      const savedOk = await persistPipeline({
        mode: "verbatim_notes",
        stage: "complete",
        lectureTitle,
        sections,
        mcqs,
        fellBackToFlash
      });
      if (savedOk) showError("");

      throwIfAborted(signal);
      $("restoreBanner").hidden = true;
      const notice = $("restoredNotice");
      if (resumed) {
        notice.textContent = "♻️ تم الاستكمال من التفريغ المحفوظ من غير إعادة تفريغ. لتشغيل الصوت، اضغط «🔊 ربط ملف الصوت» بالأعلى.";
        notice.hidden = false;
      } else if (fellBackToFlash) {
        notice.textContent = "ℹ️ ملاحظة: تعذر استخدام Gemini Transcribe 1 مؤقتاً، فتم التفريغ والتنسيق مباشرة في خطوة واحدة عبر Gemini 3.5 Flash-Lite السريع بنجاح. · سبب التحويل: " + ((window.GeminiClient && GeminiClient.getLastTranscribe1Error && GeminiClient.getLastTranscribe1Error()) || "غير مسجل");
        notice.hidden = false;
      } else if (mcqWarning) {
        notice.textContent = `⚠️ تم تجهيز التفريغ بنجاح، لكن تعذر توليد بنك الأسئلة (MCQs): ${mcqWarning}`;
        notice.hidden = false;
      } else {
        notice.hidden = true;
      }
      renderVerbatimResults(currentResult, hasRealAudio);
      showStage("stageResults");
      return;
    }

    // ---- Slide Fusion Mode ----
    setStepState("fuse", "active");
    setProgress(66, "جاري دمج السلايدات بالتوازي الذكي وبناء رادار التريكات...");
    const fusionResult = await GeminiClient.fuseLectureBatched(
      slidesData,
      fullTranscript,
      { router, fusionModel },
      (done, total, stats) => {
        setProgress(66 + (done / total) * 22, `دمج الدفعة ${done} من ${total} (10 سلايدات/دفعة)${formatTierStats(stats)}...`);
      },
      signal
    );
    throwIfAborted(signal);
    const mergedSlides = fusionResult.slides;
    const missingSlides = fusionResult.missingSlides || [];
    attachOriginalSlides(mergedSlides, slidesData);
    setStepState("fuse", "done");

    await persistPipeline({
      mode: "slide_fusion",
      stage: "fusion",
      mergedSlides: mergedForStorage(mergedSlides),
      missingSlides,
      fellBackToFlash,
      summary_line: "",
      mcqs: []
    });

    let mcqResult = { summary_line: "", mcqs: [] };
    let mcqWarning = "";
    if (includeMcqs) {
      setStepState("mcqs", "active");
      setProgress(90, "جاري توليد بنك أسئلة ليلة الامتحان (High-Yield MCQs)...");
      try {
        const activeSlides = mergedSlides.filter((s) => !s.skipped);
        mcqResult = await GeminiClient.generateMcqs(lectureTitle, activeSlides.length ? activeSlides : mergedSlides, { router, fusionModel }, signal);
        if (!Array.isArray(mcqResult.mcqs) || !mcqResult.mcqs.length) {
          mcqWarning = "تعذر استخراج أسئلة MCQ من المحاضرة.";
        }
      } catch (mcqErr) {
        if (mcqErr && mcqErr.name === "AbortError") throw mcqErr;
        console.warn("MCQ step warning:", mcqErr);
        mcqWarning = (mcqErr && mcqErr.message) || "خطأ غير متوقع أثناء توليد الأسئلة";
      }
    }
    throwIfAborted(signal);
    setStepState("mcqs", "done");
    setProgress(100, "تم تجهيز المحاضرة بنجاح!");

    currentResult = {
      mode: "slide_fusion",
      lecture_title: lectureTitle,
      summary_line: mcqResult.summary_line || "",
      slides: mergedSlides,
      missingSlides,
      mcqs: Array.isArray(mcqResult.mcqs) ? mcqResult.mcqs : [],
      fellBackToFlash,
      tierStats: { ...router.stats },
      actualCost: GeminiClient.computeActualCostSummary(router.usage, fusionModel),
      mcqWarning
    };

    const savedOk = await persistPipeline({
      mode: "slide_fusion",
      stage: "complete",
      mergedSlides: mergedForStorage(mergedSlides),
      missingSlides,
      fellBackToFlash,
      summary_line: currentResult.summary_line,
      mcqs: currentResult.mcqs
    });
    if (savedOk) showError("");

    throwIfAborted(signal);
    $("restoreBanner").hidden = true;
    const notice = $("restoredNotice");
    if (resumed) {
      notice.textContent =
        "♻️ تم الاستكمال من التفريغ المحفوظ من غير إعادة تفريغ. لتشغيل الصوت، اضغط «🔊 ربط ملف الصوت» بالأعلى." +
        imagesOmittedNote();
      notice.hidden = false;
    } else if (fellBackToFlash) {
      notice.textContent =
        "ℹ️ ملاحظة: تعذر استخدام Gemini Transcribe 1 مؤقتاً، فتم التفريغ والتنسيق مباشرة في خطوة واحدة عبر Gemini 3.5 Flash-Lite السريع بنجاح. · سبب التحويل: " + ((window.GeminiClient && GeminiClient.getLastTranscribe1Error && GeminiClient.getLastTranscribe1Error()) || "غير مسجل");
      notice.hidden = false;
    } else if (mcqWarning) {
      notice.textContent = `⚠️ تم دمج السلايدات بنجاح، لكن تعذر توليد بنك الأسئلة (MCQs): ${mcqWarning}`;
      notice.hidden = false;
    } else {
      notice.hidden = true;
    }
    renderResults(currentResult, hasRealAudio);
    showStage("stageResults");
  }

  $("startBtn").addEventListener("click", async () => {
    if (isRunning) return;
    const { hasGoogle } = getActiveTierCounts();
    if (!hasGoogle) {
      openSettings();
      showError("يرجى إدخال مفتاح Google Gemini API واحد على الأقل (المجاني أو المدفوع) لتفريغ الصوت.");
      return;
    }
    if (outputMode === "slide_fusion" && !pdfFile) {
      showError("في وضع «دمج السلايدات» يرجى رفع ملف الـ PDF، أو اختر وضع «تفريغ منظّم على لسان الدكتور» للعمل بالصوت فقط.");
      return;
    }

    const mode = outputMode;
    const filterChatter = $("filterChatterCheck").checked;
    const includeMcqs = $("includeMcqsCheck").checked;
    const router = GeminiClient.createTierRouter(getKeyConfig());
    const signal = beginProcessing();
    configureStepLabels(mode, !!pdfFile, includeMcqs);

    try {
      let slidesData = null;
      let autoVocab = "";
      let lectureTitle = (audioFile && audioFile.name ? audioFile.name.replace(/\.[^.]+$/, "") : "محاضرة طبية");

      // Step 1: Optional PDF extraction (text vocab in verbatim mode; full Vision in slide_fusion mode)
      setStepState("pdf", "active");
      if (pdfFile) {
        setProgress(4, mode === "verbatim_notes"
          ? "جاري استخراج المصطلحات الطبية من الـ PDF لضبط الإملاء..."
          : "جاري فحص السلايدات والرسومات الطبية وتحويلها لـ Vision...");
        slidesData = await PdfParser.extractSlides(pdfFile, (i, total, vCount) => {
          setProgress(4 + (i / total) * 14, `قراءة صفحة ${i} من ${total}${mode === "slide_fusion" && vCount ? ` (${vCount} Vision)` : ""}...`);
        }, signal, { textOnly: mode === "verbatim_notes" });
        throwIfAborted(signal);
        lectureTitle = slidesData.fileName || lectureTitle;
        autoVocab = GeminiClient.extractMedicalVocabularyFromSlides(slidesData, 400);
      } else {
        setProgress(12, "وضع الصوت فقط — تخطي السلايدات والانتقال فوراً للصوت...");
      }
      setStepState("pdf", "done");

      const stored = slidesForStorage(slidesData);
      await persistPipeline({
        mode,
        stage: "slides",
        lectureTitle,
        filterChatter,
        includeMcqs,
        slidesData: stored.slidesData,
        imagesOmitted: stored.imagesOmitted,
        transcript: null,
        sections: null,
        mergedSlides: null,
        missingSlides: [],
        fellBackToFlash: false,
        summary_line: "",
        mcqs: []
      });

      // Step 2: Fast Audio Preparation
      setStepState("compress", "active");
      setProgress(20, "جاري تجهيز الصوت للرفع السريع...");
      const enableSplit = $("splitLargeAudioCheck").checked;
      const audioPack = await AudioCompressor.prepareAudio(audioFile, (pct, msg) => {
        setProgress(20 + (pct / 100) * 10, msg);
      }, signal, { enableSplit });
      throwIfAborted(signal);
      setStepState("compress", "done");

      const tierNames = router.tiers.map((t) => t.label).join(" → ");
      const statsParts = [
        mode === "verbatim_notes"
          ? (slidesData ? `📝 تفريغ منظّم + قاموس من ${slidesData.totalSlides} صفحة` : "📝 تفريغ منظّم (صوت فقط)")
          : `📄 ${slidesData.totalSlides} سلايد${slidesData.visionSlides ? ` (${slidesData.visionSlides} Vision)` : ""}`,
        `🎙️ ${AudioCompressor.formatBytes(audioPack.processedSize)}${audioPack.durationSec ? ` (${AudioCompressor.formatTime(audioPack.durationSec)})` : ""}${audioPack.parts ? ` · ✂️ ${audioPack.parts.length} أجزاء بالتوازي` : ""}`,
        `🔑 ${tierNames}`
      ];
      $("procStats").textContent = statsParts.join(" · ");
      $("procStats").hidden = false;

      // Merge user custom vocabulary + auto-extracted PDF medical vocabulary (up to 1000 terms)
      const combinedVocab = [settings.customVocab, autoVocab].filter(Boolean).join(", ");

      // Step 3: Single-Request 8-Hour Transcription via Gemini Transcribe 1
      setStepState("transcribe", "active");
      setProgress(32, "جاري رفع الملف الصوتي وتفريغه بدقة كلمة بكلمة عبر Gemini Transcribe 1...");
      const transcribeRes = await GeminiClient.transcribeLectureAudio(
        audioPack,
        {
          router,
          fusionModel: settings.fusionModel || GeminiClient.DEFAULT_MODEL,
          customVocab: combinedVocab,
          directVerbatimOnFallback: mode === "verbatim_notes",
          filterChatter
        },
        (info) => {
          if (info.multiPart) {
            const done = info.completedParts || 0;
            const tot = info.totalParts || 1;
            const basePct = 32 + (done / tot) * 32;
            if (info.phase === "part_done") {
              setProgress(32 + (done / tot) * 32, `✂️ اكتمل تفريغ ${done} من ${tot} أجزاء بالتوازي...`);
            } else if (info.phase === "upload") {
              const pct = info.uploadPct || 0;
              const spdStr = info.speedBps > 0 ? ` · ${(info.speedBps / (1024 * 1024)).toFixed(1)} MB/s` : "";
              setProgress(Math.min(63, basePct + (pct / 100) * (16 / tot)), `✂️ ${done}/${tot} مكتمل · رفع جزء ${info.partIndex} (${info.tierLabel}): ${pct}%${spdStr}...`);
            } else if (info.phase === "retry") {
              setProgress(Math.min(63, basePct + (18 / tot)), `↻ إعادة محاولة جزء ${info.partIndex} (${info.attempt}/3) بعد ${info.waitSec}ث — ${info.reason || "انقطاع"}...`);
            } else if (info.phase === "transcribe") {
              const sec = info.elapsedSec || 0;
              setProgress(Math.min(63, basePct + (18 / tot)), `✂️ ${done}/${tot} مكتمل · ${info.singlePass ? "تفريغ وتنسيق مباشر" : "تفريغ"} جزء ${info.partIndex} [${info.tierLabel}]${sec ? ` — ${sec}ث` : ""}...`);
            }
            return;
          }
          if (info.phase === "upload") {
            const pct = info.uploadPct || 0;
            const upStr = `${AudioCompressor.formatBytes(info.uploadedBytes || 0)} / ${AudioCompressor.formatBytes(info.totalBytes || 0)}`;
            const spdStr = info.speedBps > 0 ? ` · ${(info.speedBps / (1024 * 1024)).toFixed(1)} MB/s` : "";
            setProgress(32 + (pct / 100) * 14, `رفع الصوت (${info.tierLabel}): ${pct}% (${upStr}${spdStr})...`);
          } else if (info.phase === "transcribe") {
            const sec = info.elapsedSec || 0;
            const pct = Math.min(63, 47 + Math.round(sec / 8));
            const extra = info.fellBackToFlash ? " (تحويل تلقائي لـ Flash)" : " (توقيتات كلمة بكلمة)";
            setProgress(pct, `جاري التفريغ عبر ${info.model} [${info.tierLabel}]${extra}${sec ? ` — ${sec} ثانية` : ""}...`);
          }
        },
        signal
      );
      throwIfAborted(signal);
      setStepState("transcribe", "done");

      const fullTranscript = transcribeRes.transcript;
      const fellBackToFlash = !!transcribeRes.fellBackToFlash;

      await persistPipeline({ stage: "transcript", transcript: fullTranscript, fellBackToFlash });

      await finishFromTranscript(mode, lectureTitle, slidesData, fullTranscript, router, signal, {
        hasRealAudio: true,
        fellBackToFlash,
        filterChatter,
        includeMcqs,
        preformattedSections: transcribeRes.preformattedSections || null
      });
    } catch (err) {
      handlePipelineError(err, signal);
    } finally {
      endProcessing();
    }
  });

  // Resume from a saved transcript — supports BOTH modes!
  $("resumeSavedBtn").addEventListener("click", async () => {
    if (isRunning || !savedState || !savedState.transcript) return;
    const { total } = getActiveTierCounts();
    if (!total) {
      openSettings();
      return;
    }
    const mode = savedState.mode || (savedState.slidesData ? "slide_fusion" : "verbatim_notes");
    const lectureTitle = savedState.lectureTitle || (savedState.slidesData && savedState.slidesData.fileName) || "المحاضرة";
    const router = GeminiClient.createTierRouter(getKeyConfig());
    const slidesData = savedState.slidesData || null;
    const fullTranscript = savedState.transcript;
    const fellBackToFlash = !!savedState.fellBackToFlash;
    const filterChatter = savedState.filterChatter !== false;
    const includeMcqs = !!savedState.includeMcqs;
    const signal = beginProcessing();
    configureStepLabels(mode, !!slidesData, includeMcqs);
    ["pdf", "compress", "transcribe"].forEach((s) => setStepState(s, "done"));
    $("procStats").textContent =
      `♻️ استكمال من تفريغ محفوظ · 🔑 ${router.tiers.map((t) => t.label).join(" → ")}`;
    $("procStats").hidden = false;
    setProgress(64, "استكمال المعالجة من التفريغ المحفوظ...");
    try {
      await finishFromTranscript(mode, lectureTitle, slidesData, fullTranscript, router, signal, {
        resumed: true,
        hasRealAudio: false,
        fellBackToFlash,
        filterChatter,
        includeMcqs
      });
    } catch (err) {
      handlePipelineError(err, signal);
    } finally {
      endProcessing();
    }
  });

  $("discardSavedBtn").addEventListener("click", async () => {
    if (isRunning) return;
    await clearSavedState();
    showError("");
    showStage("stageUpload");
  });

  $("cancelProcBtn").addEventListener("click", () => {
    if (!isRunning || !abortController) return;
    $("cancelProcBtn").disabled = true;
    $("cancelProcBtn").textContent = "جاري الإلغاء...";
    abortController.abort();
  });

  // DEMO MODE
  $("demoBtn").addEventListener("click", () => {
    if (isRunning) return;
    $("audioEl").pause();
    isDemo = true;
    $("restoredNotice").hidden = true;
    currentResult = { ...window.DemoLecture, mode: "slide_fusion" };
    renderResults(currentResult, false);
    showStage("stageResults");
  });

  // RESULTS RENDERING
  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatBilingualText(text) {
    return escapeHtml(text).replace(/\*\*([^*]+)\*\*/g, '<span class="en-term">$1</span>');
  }

  function formatVerbatimText(text) {
    return escapeHtml(text).replace(/\*\*([^*]+)\*\*/g, '<strong class="v-term">$1</strong>');
  }

  function safeInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
  }

  // ---- v5.4 Verbatim Organized Study Document Renderer (Exact Clean PDF Match) ----
  function renderVerbatimResults(data, hasRealAudio) {
    document.body.classList.add("mode-verbatim");
    document.body.classList.remove("print-include-orig");
    $("printOrigCheck").checked = false;
    $("printOrigWrap").hidden = true;

    const sections = data.sections || [];
    $("resTitle").textContent = data.lecture_title || "تفريغ المحاضرة المنظّم";
    const costStr = data.actualCost && data.actualCost.totalTokensK
      ? ` · 💰 ${data.actualCost.totalTokensK}K توكن ($${data.actualCost.paidUsd.toFixed(3)})`
      : "";
    $("resMeta").textContent =
      `📝 ${sections.length} قسم منظّم على لسان الدكتور` +
      ((data.mcqs && data.mcqs.length) ? ` · ${data.mcqs.length} سؤال امتحان` : "") +
      formatTierStats(data.tierStats) + costStr;

    $("radarSummary").hidden = true;
    $("filterPills").hidden = true;
    $("slidesFeed").hidden = true;
    $("verbatimFeed").hidden = false;
    $("audioDock").hidden = !hasRealAudio;
    $("reattachAudioBtn").hidden = hasRealAudio || isDemo;
    $("searchInput").value = "";

    renderVerbatimFeed();
    renderMcqs(data.mcqs || [], data.mcqWarning || "");
    $("mcqSection").hidden = !(data.mcqs && data.mcqs.length) && !data.mcqWarning;
  }

  function renderVerbatimFeed() {
    if (!currentResult || currentResult.mode !== "verbatim_notes") return;
    const feed = $("verbatimFeed");
    const q = $("searchInput").value.trim().toLowerCase();
    const sections = currentResult.sections || [];

    const filtered = sections.filter((sec) => {
      if (!q) return true;
      const bodyText = (sec.blocks || [])
        .map((b) => b.type === "p" ? b.text : (b.items || []).join(" "))
        .join(" ");
      return `${sec.title || ""} ${bodyText}`.toLowerCase().includes(q);
    });

    if (!filtered.length) {
      feed.innerHTML = `<div class="empty-state">لا توجد فقرات مطابقة لبحثك.</div>`;
      return;
    }

    const sectionsHtml = filtered.map((sec, idx) => {
      const tsHtml = sec.timestamp_label
        ? `<button type="button" class="v-ts" data-seek="${Math.max(0, Number(sec.timestamp_sec) || 0)}">▶ ${escapeHtml(sec.timestamp_label)}</button>`
        : "";

      const blocksHtml = (sec.blocks || []).map((b) => {
        if (b.type === "ul" && Array.isArray(b.items) && b.items.length) {
          return `<ul>${b.items.map((it) => `<li>${formatVerbatimText(it)}</li>`).join("")}</ul>`;
        }
        if (b.type === "ol" && Array.isArray(b.items) && b.items.length) {
          return `<ol>${b.items.map((it) => `<li>${formatVerbatimText(it)}</li>`).join("")}</ol>`;
        }
        if (b.text) {
          return `<p>${formatVerbatimText(b.text)}</p>`;
        }
        return "";
      }).join("");

      const divider = idx < filtered.length - 1 ? `<hr class="v-divider" />` : "";
      return `
        <section class="v-section">
          <div class="v-heading-bar">
            <h3 class="v-heading-title">${escapeHtml(sec.title || `القسم ${idx + 1}`)}</h3>
            ${tsHtml}
          </div>
          <div class="v-body">${blocksHtml}</div>
        </section>
        ${divider}`;
    }).join("");

    feed.innerHTML = `<article class="verbatim-doc">${sectionsHtml}</article>`;
  }

  // ---- Slide Fusion Renderer ----
  function renderResults(data, hasRealAudio) {
    document.body.classList.remove("mode-verbatim");
    $("printOrigCheck").checked = false;
    document.body.classList.remove("print-include-orig");
    $("printOrigWrap").hidden = false;
    $("filterPills").hidden = false;
    $("verbatimFeed").hidden = true;
    $("slidesFeed").hidden = false;

    const allSlides = data.slides || [];
    allSlides.forEach((s, i) => {
      s.slide_number = safeInt(s.slide_number, i + 1);
      s.timestamp_sec = Math.max(0, Number(s.timestamp_sec) || 0);
    });
    const skippedCount = allSlides.filter((s) => s.skipped).length;
    const slides = allSlides.filter((s) => !s.skipped);

    (data.mcqs || []).forEach((m) => {
      const optCount = Array.isArray(m.options) ? m.options.length : 0;
      m.answer_index = Math.min(Math.max(safeInt(m.answer_index, 0), 0), Math.max(optCount - 1, 0));
    });
    const redSlides = slides.filter((s) => s.emphasis_level === "high" || (s.radar_flags && s.radar_flags.length));

    $("resTitle").textContent = data.lecture_title || "المحاضرة المدمجة";
    const missing = (data.missingSlides || []).map((n) => safeInt(n, 0)).filter(Boolean);
    $("resMeta").textContent =
      `${slides.length} سلايد مشروح` +
      (skippedCount ? ` (تم استبعاد ${skippedCount} صفحة مراجع/غير مشروحة)` : "") +
      ` · ${redSlides.length} سلايد على رادار التريكات · ${(data.mcqs || []).length} سؤال امتحان` +
      formatTierStats(data.tierStats) +
      (data.actualCost && data.actualCost.totalTokensK ? ` · 💰 ${data.actualCost.totalTokensK}K توكن ($${data.actualCost.paidUsd.toFixed(3)})` : "") +
      (missing.length ? ` · ⚠️ تعذر دمج السلايدات: ${missing.join("، ")}` : "");

    const radarSummary = $("radarSummary");
    const radarChips = $("radarChips");
    if (redSlides.length) {
      radarChips.innerHTML = redSlides
        .map((s) => `<button type="button" class="radar-chip" data-jump="slide-${s.slide_number}">سلايد ${s.slide_number} 🔴</button>`)
        .join("");
      radarSummary.hidden = false;
    } else {
      radarSummary.hidden = true;
    }

    $("audioDock").hidden = !hasRealAudio;
    $("reattachAudioBtn").hidden = hasRealAudio || isDemo;
    activeFilter = "all";
    $("searchInput").value = "";
    document.querySelectorAll("#filterPills .pill").forEach((p) => {
      p.classList.toggle("active", p.dataset.filter === "all");
    });

    renderSlidesFeed();
    renderMcqs(data.mcqs || [], data.mcqWarning || "");
  }

  function renderSlidesFeed() {
    if (!currentResult || currentResult.mode === "verbatim_notes") return;
    const feed = $("slidesFeed");
    const mcqSec = $("mcqSection");

    if (activeFilter === "mcqs") {
      feed.hidden = true;
      $("radarSummary").hidden = true;
      mcqSec.hidden = false;
      return;
    }

    feed.hidden = false;
    const slides = (currentResult.slides || []).filter((s) => !s.skipped);
    const hasRed = slides.some(
      (s) => s.emphasis_level === "high" || (s.radar_flags && s.radar_flags.length)
    );
    $("radarSummary").hidden = !hasRed;
    const q = $("searchInput").value.trim().toLowerCase();

    const filtered = slides.filter((s) => {
      const flags = s.radar_flags || [];
      if (activeFilter === "red") {
        if (s.emphasis_level !== "high" && !flags.length) return false;
      } else if (activeFilter !== "all") {
        if (!flags.some((f) => f.type === activeFilter)) return false;
      }
      if (q) {
        const hay = `${s.title} ${s.doctor_explanation} ${s.raw_text} ${flags.map((f) => f.quote + " " + f.why_it_matters).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    mcqSec.hidden = activeFilter !== "all" || !(currentResult.mcqs && currentResult.mcqs.length);

    if (!filtered.length) {
      feed.innerHTML = `<div class="empty-state">لا توجد سلايدات مطابقة لهذا الفلتر أو البحث.</div>`;
      return;
    }

    feed.innerHTML = filtered
      .map((s) => {
        const flags = s.radar_flags || [];
        const isRed = s.emphasis_level === "high" || flags.length > 0;
        const radarHtml = flags.length
          ? `<div class="radar-box">
              ${flags.map((f) => `
                <div class="radar-item">
                  <span class="radar-badge ${["off_slide", "explicit_alert", "repeated", "contrast"].includes(f.type) ? f.type : ""}">${escapeHtml(f.badge || "رادار التريكات")}</span>
                  <div class="radar-quote">${formatBilingualText(f.quote)}</div>
                  ${f.why_it_matters ? `<div class="radar-why">${formatBilingualText(f.why_it_matters)}</div>` : ""}
                </div>`).join("")}
            </div>`
          : "";

        const tsHtml = s.timestamp_label
          ? `<button type="button" class="ts-btn" data-seek="${Number(s.timestamp_sec || 0)}">▶ ${escapeHtml(s.timestamp_label)}</button>`
          : "";

        const visionBadge = s.is_vision
          ? `<span class="vision-tag">${s.vision_reason === "diagram" ? "👁️ Vision (صورة/رسمة)" : "👁️ Vision"}</span>`
          : "";

        const origContent =
          (s.raw_text ? `<div class="orig-text">${escapeHtml(s.raw_text)}</div>` : "") +
          (s.image_base64 ? `<img class="orig-img" src="data:image/jpeg;base64,${escapeHtml(s.image_base64)}" alt="Slide ${s.slide_number}" loading="lazy" />` : "");

        const origHtml = origContent
          ? `<details class="orig-details">
              <summary>عرض أصل السلايد${s.is_vision ? " (صورة)" : ""}</summary>
              ${origContent}
            </details>`
          : "";

        return `
          <article class="slide-card ${isRed ? "is-red" : ""}" id="slide-${s.slide_number}">
            <div class="slide-head">
              <div class="slide-id">
                <span class="slide-num">سلايد ${s.slide_number}${isRed ? " 🔴" : ""}</span>
                ${visionBadge}
                <h3 class="slide-title">${escapeHtml(s.title || "")}</h3>
              </div>
              ${tsHtml}
            </div>
            ${radarHtml}
            <div class="slide-explanation">${formatBilingualText(s.doctor_explanation || "")}</div>
            ${origHtml}
          </article>`;
      })
      .join("");
  }

  // ---- Transcript download (saved IndexedDB transcript -> .txt) ----
  function transcriptFileName(title) {
    const base = String(title || (savedState && savedState.lectureTitle) || "lecture")
      .replace(/\.[^.]+$/, "")
      .replace(/[\\/:*?"<>|]+/g, "-")
      .trim();
    return (base || "lecture") + "-transcript.txt";
  }

  function setTranscriptButtonVisible(visible) {
    const btn = $("transcriptTxtBtn");
    const sep = $("transcriptTxtSep");
    if (btn) btn.hidden = !visible;
    if (sep) sep.hidden = !visible;
  }

  async function refreshTranscriptButton() {
    let state = savedState;
    if (!state) {
      try { state = await window.LectureStore.load(); } catch (_) { state = null; }
    }
    const has = !!(state && typeof state.transcript === "string" && state.transcript.trim());
    setTranscriptButtonVisible(has);
    return has;
  }

  $("transcriptTxtBtn").addEventListener("click", async () => {
    let state = null;
    try {
      state = await window.LectureStore.load();
    } catch (err) {
      showError("تعذر قراءة الحفظ المحلي على المتصفح ده: " + ((err && err.message) || "خطأ غير معروف"));
      return;
    }
    const transcript = state && typeof state.transcript === "string" ? state.transcript.trim() : "";
    if (!transcript) {
      setTranscriptButtonVisible(false);
      showError("مفيش تفريغ محفوظ على الجهاز ده. التفريغ بيتحفظ في المتصفح اللي عملت عليه التشغيل بس.");
      return;
    }
    const blob = new Blob([transcript], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = transcriptFileName(state.lectureTitle);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  });

  function renderMcqs(mcqs, mcqError) {
    mcqState = { answered: 0, correct: 0 };
    const mcqFailed = !!mcqError && !mcqs.length;
    $("mcqScore").textContent = mcqs.length ? `0 / ${mcqs.length}` : (mcqFailed ? "فشل" : "0 / 0");
    $("mcqScore").style.background = mcqFailed ? "#FEF2F2" : "";
    $("mcqScore").style.color = mcqFailed ? "#991B1B" : "";
    if (mcqFailed) {
      $("mcqList").innerHTML = `<div class="empty-state">⚠️ بنك الأسئلة مااتعملش: ${escapeHtml(mcqError)}</div>`;
      return;
    }
    $("mcqList").innerHTML = mcqs
      .map((m, idx) => {
        const ansIdx = safeInt(m.answer_index, 0);
        return `
      <div class="mcq-card" data-qidx="${idx}" data-ans="${ansIdx}">
        <div class="mcq-q">${idx + 1}. ${escapeHtml(m.question)}</div>
        <div class="mcq-opts">
          ${(m.options || []).map((opt, oIdx) => `<button type="button" class="mcq-opt${oIdx === ansIdx ? " print-correct" : ""}" data-oidx="${oIdx}">${escapeHtml(opt)}</button>`).join("")}
        </div>
        <div class="mcq-rationale" hidden>${formatBilingualText(m.rationale || "")}</div>
      </div>`;
      })
      .join("");
  }

  $("filterPills").addEventListener("click", (e) => {
    const btn = e.target.closest(".pill");
    if (!btn) return;
    activeFilter = btn.dataset.filter;
    document.querySelectorAll("#filterPills .pill").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    renderSlidesFeed();
  });

  $("searchInput").addEventListener("input", () => {
    if (currentResult && currentResult.mode === "verbatim_notes") renderVerbatimFeed();
    else renderSlidesFeed();
  });

  $("printOrigCheck").addEventListener("change", (e) => {
    document.body.classList.toggle("print-include-orig", e.target.checked);
  });

  $("radarChips").addEventListener("click", (e) => {
    const chip = e.target.closest(".radar-chip");
    if (!chip) return;
    if (activeFilter === "mcqs") {
      activeFilter = "all";
      document.querySelectorAll("#filterPills .pill").forEach((p) => p.classList.toggle("active", p.dataset.filter === "all"));
      renderSlidesFeed();
    }
    const target = $(chip.dataset.jump);
    if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  function seekAudio(sec) {
    if (isDemo) return;
    const audioEl = $("audioEl");
    if (!audioEl.src || $("audioDock").hidden) return;
    audioEl.currentTime = Number(sec || 0);
    audioEl.play().catch(() => {});
  }

  $("slidesFeed").addEventListener("click", (e) => {
    const btn = e.target.closest(".ts-btn");
    if (btn) seekAudio(btn.dataset.seek);
  });

  $("verbatimFeed").addEventListener("click", (e) => {
    const btn = e.target.closest(".v-ts");
    if (btn) seekAudio(btn.dataset.seek);
  });

  $("mcqList").addEventListener("click", (e) => {
    const optBtn = e.target.closest(".mcq-opt");
    if (!optBtn || optBtn.disabled) return;
    const card = optBtn.closest(".mcq-card");
    const ans = Number(card.dataset.ans);
    const chosen = Number(optBtn.dataset.oidx);

    card.querySelectorAll(".mcq-opt").forEach((b, i) => {
      b.disabled = true;
      if (i === ans) b.classList.add("correct");
      else if (i === chosen) b.classList.add("wrong");
    });

    card.querySelector(".mcq-rationale").hidden = false;
    mcqState.answered++;
    if (chosen === ans) mcqState.correct++;
    $("mcqScore").textContent = `${mcqState.correct} / ${currentResult.mcqs.length}`;
  });

  let autoOpenedDetails = [];
  window.addEventListener("beforeprint", () => {
    autoOpenedDetails = [];
    if (!document.body.classList.contains("print-include-orig")) return;
    document.querySelectorAll(".orig-details").forEach((d) => {
      if (!d.open) {
        d.open = true;
        autoOpenedDetails.push(d);
      }
    });
  });
  window.addEventListener("afterprint", () => {
    autoOpenedDetails.forEach((d) => { d.open = false; });
    autoOpenedDetails = [];
  });

  $("exportPdfBtn").addEventListener("click", () => window.print());
  $("newLectureBtn").addEventListener("click", async () => {
    if (isRunning) return;
    $("audioEl").pause();
    $("audioDock").hidden = true;
    $("reattachAudioBtn").hidden = true;
    document.body.classList.remove("mode-verbatim", "print-include-orig");
    isDemo = false;
    currentResult = null;
    await clearSavedState();
    showStage("stageUpload");
  });
  $("brandHome").addEventListener("click", () => {
    if (isRunning) return;
    showStage("stageUpload");
  });

  // AUDIO DOCK
  const audioEl = $("audioEl");
  const speeds = [1, 1.25, 1.5, 2];
  let speedIdx = 0;

  $("audioPlayBtn").addEventListener("click", () => {
    if (audioEl.paused) audioEl.play().catch(() => {});
    else audioEl.pause();
  });
  audioEl.addEventListener("play", () => ($("audioPlayBtn").textContent = "⏸"));
  audioEl.addEventListener("pause", () => ($("audioPlayBtn").textContent = "▶"));
  audioEl.addEventListener("loadedmetadata", () => {
    $("audioDuration").textContent = AudioCompressor.formatTime(audioEl.duration);
  });
  audioEl.addEventListener("timeupdate", () => {
    if (!audioEl.duration) return;
    $("audioCurrentTime").textContent = AudioCompressor.formatTime(audioEl.currentTime);
    $("audioSeek").value = (audioEl.currentTime / audioEl.duration) * 100;
  });
  $("audioSeek").addEventListener("input", (e) => {
    if (!audioEl.duration) return;
    audioEl.currentTime = (Number(e.target.value) / 100) * audioEl.duration;
  });
  $("audioSpeedBtn").addEventListener("click", () => {
    speedIdx = (speedIdx + 1) % speeds.length;
    audioEl.playbackRate = speeds[speedIdx];
    $("audioSpeedBtn").textContent = `${speeds[speedIdx]}x`;
  });

  setOutputMode("verbatim_notes");
  updateKeyStatusUI();
  restoreSavedState();
  refreshTranscriptButton();
})();
