/**
 * MIA Lecture Fusion v5.0 — Main UI Controller (Smart 3-Tier Router + Gemini Transcribe 1)
 */
(() => {
  const $ = (id) => document.getElementById(id);

  const STORAGE_KEY = "mia_fusion_settings_v5";
  const LEGACY_STORAGE_KEY = "mia_fusion_settings_v2";
  let settings = loadSettings();
  let pdfFile = null;
  let audioFile = null;
  let audioObjectUrl = null;
  let currentResult = null;
  let activeFilter = "all";
  let abortController = null;
  let isRunning = false;
  let isDemo = false;
  let mcqState = { answered: 0, correct: 0 };
  let savedState = null; // last pipeline state persisted to IndexedDB

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved && typeof saved === "object") {
        return {
          googleFreeKey: saved.googleFreeKey || "",
          googlePaidKey: saved.googlePaidKey || "",
          openRouterKey: saved.openRouterKey || "",
          fusionModel: saved.fusionModel || GeminiClient.FLASH_MODEL,
          customVocab: saved.customVocab || ""
        };
      }
      // Seamless migration from v2/v4 settings if present
      const legacy = JSON.parse(localStorage.getItem(LEGACY_STORAGE_KEY) || "{}");
      return {
        googleFreeKey: legacy.apiKey1 || "",
        googlePaidKey: legacy.apiKey2 || "",
        openRouterKey: "",
        fusionModel: GeminiClient.FLASH_MODEL,
        customVocab: legacy.customVocab || ""
      };
    } catch {
      return {
        googleFreeKey: "",
        googlePaidKey: "",
        openRouterKey: "",
        fusionModel: GeminiClient.FLASH_MODEL,
        customVocab: ""
      };
    }
  }

  function saveSettings() {
    settings.googleFreeKey = $("apiKeyFree").value.trim();
    settings.googlePaidKey = $("apiKeyPaid").value.trim();
    settings.openRouterKey = $("apiKeyOpenRouter").value.trim();
    settings.fusionModel = $("fusionModel").value || GeminiClient.FLASH_MODEL;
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

  function showStage(stageId) {
    ["stageUpload", "stageProcessing", "stageResults"].forEach((id) => {
      $(id).hidden = id !== stageId;
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function updateStartBtn() {
    $("startBtn").disabled = isRunning || !(pdfFile && audioFile);
    $("demoBtn").disabled = isRunning;
    $("importJsonBtn").disabled = isRunning;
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
  const MAX_PERSISTED_IMAGE_CHARS = 4000000; // ~3 MB of JPEG data

  function slidesForStorage(slidesData) {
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
    const origMap = new Map(((slidesData && slidesData.slides) || []).map((s) => [s.slide_number, s]));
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
    savedState = { ...(savedState || {}), ...patch, version: 3, savedAt: Date.now() };
    try {
      await window.LectureStore.save(savedState);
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
      ? " ملحوظة: صور السلايدات المصوّرة لم تُحفظ لكبر حجمها، فالاستكمال هيعتمد على نصها المستخرج بس؛ لجودة Vision كاملة ابدأ من جديد وارفع الـ PDF تاني."
      : "";
  }

  function showResumeBanner(title) {
    $("restoreBannerText").textContent =
      `♻️ فيه محاضرة محفوظة («${title || (savedState && savedState.lectureTitle) || "المحاضرة"}»)${savedAtText(savedState && savedState.savedAt)}: التفريغ الصوتي خلص واتحفظ، ` +
      `وتقدر تستكمل الدمج من غير ما تعيد التفريغ تاني.` + imagesOmittedNote();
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
    if (!state || !state.slidesData) return;
    savedState = state;
    const title = state.lectureTitle || state.slidesData.fileName || "المحاضرة";

    if (Array.isArray(state.mergedSlides) && state.mergedSlides.length) {
      isDemo = false;
      currentResult = {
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
        `لتشغيل أزرار التوقيت الصوتي، اضغط «🔊 ربط ملف الصوت» بالأعلى واختر ملف التسجيل من جهازك.` +
        imagesOmittedNote() +
        ` لبدء محاضرة جديدة وحذف المحفوظ اضغط «محاضرة جديدة».`;
      notice.hidden = false;
      showStage("stageResults");
      return;
    }

    if (state.transcript) {
      showResumeBanner(title);
      return;
    }

    $("restoreBannerText").textContent =
      `♻️ فيه سلايدات محفوظة («${title}»)${savedAtText(state.savedAt)} لكن التفريغ الصوتي ماكملش، ` +
      `فابدأ المعالجة من جديد برفع الملفات.` + imagesOmittedNote();
    $("resumeSavedBtn").hidden = true;
    $("restoreBanner").hidden = false;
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
      const longRecording =
        durationSec === null || durationSec > AudioCompressor.SAFE_DECODE_MAX_SECONDS;
      if (file.size > 3 * 1024 * 1024 && (longRecording || file.size > AudioCompressor.SAFE_DECODE_LIMIT_BYTES)) {
        const durLabel = durationSec ? ` (${AudioCompressor.formatTime(durationSec)})` : "";
        $("compressionBadgeText").textContent =
          `⚡ تسجيل طويل${durLabel} (${AudioCompressor.formatBytes(file.size)}): رفع مقسّم 8 MB بدون سحب رامات + تفريغ بطلب واحد عبر Gemini Transcribe 1.`;
        notice.hidden = false;
      }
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

  // EXPORT / IMPORT LECTURE JSON
  $("exportJsonBtn").addEventListener("click", () => {
    if (!currentResult) return;
    const payload = {
      format: "mia-lecture-fusion-v5.0",
      exportedAt: new Date().toISOString(),
      lecture_title: currentResult.lecture_title || "المحاضرة",
      summary_line: currentResult.summary_line || "",
      missingSlides: currentResult.missingSlides || [],
      fellBackToFlash: !!currentResult.fellBackToFlash,
      slides: (currentResult.slides || []).map((s) => ({
        slide_number: s.slide_number,
        title: s.title || "",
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
    a.download = `${safeName}_MIA_Fusion.json`;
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
      if (!data || !Array.isArray(data.slides) || !data.slides.length) {
        throw new Error("ملف JSON غير صالح أو لا يحتوي على سلايدات مدمجة.");
      }
      $("audioEl").pause();
      isDemo = false;
      currentResult = {
        lecture_title: data.lecture_title || file.name.replace(/\.json$/i, ""),
        summary_line: data.summary_line || "",
        slides: data.slides,
        missingSlides: Array.isArray(data.missingSlides) ? data.missingSlides : [],
        mcqs: Array.isArray(data.mcqs) ? data.mcqs : [],
        fellBackToFlash: !!data.fellBackToFlash
      };
      renderResults(currentResult, false);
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
    $("fusionModel").value = settings.fusionModel || GeminiClient.FLASH_MODEL;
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
      { key: kOr, el: sOr, provider: "openrouter", emptyMsg: "اختياري — احتياطي وتوازي للدمج والأسئلة" }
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
      if (savedState && savedState.transcript && !(savedState.mergedSlides || []).length) showResumeBanner();
      return;
    }
    console.error(err);
    showStage("stageUpload");
    if (savedState && savedState.transcript && !(savedState.mergedSlides || []).length) showResumeBanner();
    showError(`حدث خطأ أثناء المعالجة: ${(err && err.message) || "خطأ غير معروف"}`);
  }

  function endProcessing() {
    isRunning = false;
    abortController = null;
    updateStartBtn();
  }

  // Steps 4–5, shared by a fresh run and by resuming from a saved transcript.
  async function finishFromTranscript(slidesData, fullTranscript, router, signal, opts) {
    const { resumed = false, hasRealAudio = true, fellBackToFlash = false } = opts || {};
    const fusionModel = settings.fusionModel || GeminiClient.FLASH_MODEL;

    // Step 4: Batched Multimodal Fusion across all active tiers (Free -> Paid -> OpenRouter)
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
      stage: "fusion",
      mergedSlides: mergedForStorage(mergedSlides),
      missingSlides,
      fellBackToFlash,
      summary_line: "",
      mcqs: []
    });

    // Step 5: Dedicated MCQ Bank
    setStepState("mcqs", "active");
    setProgress(90, "جاري توليد بنك أسئلة ليلة الامتحان (High-Yield MCQs)...");
    let mcqResult = { summary_line: "", mcqs: [] };
    let mcqError = "";
    try {
      mcqResult = await GeminiClient.generateMcqs(slidesData.fileName, mergedSlides, { router, fusionModel }, signal);
    } catch (mcqErr) {
      if (mcqErr && mcqErr.name === "AbortError") throw mcqErr;
      mcqError = (mcqErr && mcqErr.message) || "خطأ غير معروف";
    }
    throwIfAborted(signal);
    setStepState("mcqs", "done");
    setProgress(100, "تم تجهيز المحاضرة بنجاح!");

    currentResult = {
      lecture_title: slidesData.fileName,
      summary_line: mcqResult.summary_line || "",
      slides: mergedSlides,
      missingSlides,
      mcqs: Array.isArray(mcqResult.mcqs) ? mcqResult.mcqs : [],
      mcqError,
      fellBackToFlash,
      tierStats: { ...router.stats }
    };

    const savedOk = await persistPipeline({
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
    const noticeParts = [];
    if (resumed) {
      noticeParts.push(
        "♻️ تم الاستكمال من التفريغ المحفوظ من غير إعادة تفريغ. لتشغيل الصوت، اضغط «🔊 ربط ملف الصوت» بالأعلى." +
        imagesOmittedNote() +
        " لبدء محاضرة جديدة وحذف المحفوظ اضغط «محاضرة جديدة»."
      );
    }
    if (fellBackToFlash) {
      noticeParts.push("ℹ️ ملاحظة: تعذر استخدام Gemini Transcribe 1 مؤقتاً، فتم التفريغ تلقائياً عبر Gemini 3.8 Flash بنجاح — من غير توقيتات كلمة بكلمة.");
    }
    if (mcqError) {
      noticeParts.push("⚠️ السلايدات اتعملت، لكن بنك الأسئلة فشل: " + mcqError);
    }
    if (noticeParts.length) {
      notice.textContent = noticeParts.join("\n");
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
    const router = GeminiClient.createTierRouter(getKeyConfig());
    const signal = beginProcessing();

    try {
      // Step 1: PDF + Auto Vision for scanned slides & embedded medical diagrams
      setStepState("pdf", "active");
      setProgress(4, "جاري فحص السلايدات والرسومات الطبية وتحويلها لـ Vision...");
      const slidesData = await PdfParser.extractSlides(pdfFile, (i, total, vCount) => {
        setProgress(4 + (i / total) * 14, `قراءة سلايد ${i} من ${total}${vCount ? ` (${vCount} سلايد Vision)` : ""}...`);
      }, signal);
      throwIfAborted(signal);
      setStepState("pdf", "done");

      const stored = slidesForStorage(slidesData);
      await persistPipeline({
        stage: "slides",
        lectureTitle: slidesData.fileName,
        slidesData: stored.slidesData,
        imagesOmitted: stored.imagesOmitted,
        transcript: null,
        mergedSlides: null,
        missingSlides: [],
        fellBackToFlash: false,
        summary_line: "",
        mcqs: []
      });

      // Step 2: Zero-Crash Audio Preparation
      setStepState("compress", "active");
      setProgress(20, "جاري تجهيز الصوت بطريقة آمنة على الرامات...");
      const audioPack = await AudioCompressor.prepareAudio(audioFile, (pct, msg) => {
        setProgress(20 + (pct / 100) * 10, msg);
      }, signal);
      throwIfAborted(signal);
      setStepState("compress", "done");

      const tierNames = router.tiers.map((t) => t.label).join(" → ");
      const statsParts = [
        `📄 ${slidesData.totalSlides} سلايد${slidesData.visionSlides ? ` (${slidesData.visionSlides} Vision)` : ""}`,
        `🎙️ ${AudioCompressor.formatBytes(audioPack.processedSize)}${audioPack.durationSec ? ` (${AudioCompressor.formatTime(audioPack.durationSec)})` : ""}`,
        `🔑 ${tierNames}`
      ];
      $("procStats").textContent = statsParts.join(" · ");
      $("procStats").hidden = false;

      // Step 3: Single-Request 8-Hour Transcription via Gemini Transcribe 1
      setStepState("transcribe", "active");
      setProgress(32, "جاري رفع الملف الصوتي وتفريغه بدقة كلمة بكلمة عبر Gemini Transcribe 1...");
      const transcribeRes = await GeminiClient.transcribeLectureAudio(
        audioPack,
        {
          router,
          fusionModel: settings.fusionModel || GeminiClient.FLASH_MODEL,
          customVocab: settings.customVocab
        },
        (info) => {
          if (info.phase === "upload") {
            const pct = info.uploadPct || 0;
            const upStr = `${AudioCompressor.formatBytes(info.uploadedBytes || 0)} / ${AudioCompressor.formatBytes(info.totalBytes || 0)}`;
            setProgress(32 + (pct / 100) * 14, `رفع الصوت (${info.tierLabel}): ${pct}% (${upStr})...`);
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

      await finishFromTranscript(slidesData, fullTranscript, router, signal, {
        hasRealAudio: true,
        fellBackToFlash
      });
    } catch (err) {
      handlePipelineError(err, signal);
    } finally {
      endProcessing();
    }
  });

  // Resume fusion from a saved transcript — can use ANY of the 3 tiers (including OpenRouter!)
  $("resumeSavedBtn").addEventListener("click", async () => {
    if (isRunning || !savedState || !savedState.transcript || !savedState.slidesData) return;
    const { total } = getActiveTierCounts();
    if (!total) {
      openSettings();
      return;
    }
    const router = GeminiClient.createTierRouter(getKeyConfig());
    const slidesData = savedState.slidesData;
    const fullTranscript = savedState.transcript;
    const fellBackToFlash = !!savedState.fellBackToFlash;
    const signal = beginProcessing();
    ["pdf", "compress", "transcribe"].forEach((s) => setStepState(s, "done"));
    $("procStats").textContent =
      `♻️ استكمال من تفريغ محفوظ · 📄 ${slidesData.totalSlides || (slidesData.slides || []).length} سلايد · 🔑 ${router.tiers.map((t) => t.label).join(" → ")}`;
    $("procStats").hidden = false;
    setProgress(64, "استكمال الدمج من التفريغ المحفوظ...");
    try {
      await finishFromTranscript(slidesData, fullTranscript, router, signal, {
        resumed: true,
        hasRealAudio: false,
        fellBackToFlash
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
    currentResult = window.DemoLecture;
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

  function safeInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
  }

  function renderResults(data, hasRealAudio) {
    const slides = data.slides || [];
    slides.forEach((s, i) => {
      s.slide_number = safeInt(s.slide_number, i + 1);
      s.timestamp_sec = Math.max(0, Number(s.timestamp_sec) || 0);
    });
    (data.mcqs || []).forEach((m) => {
      const optCount = Array.isArray(m.options) ? m.options.length : 0;
      m.answer_index = Math.min(Math.max(safeInt(m.answer_index, 0), 0), Math.max(optCount - 1, 0));
    });
    const redSlides = slides.filter((s) => s.emphasis_level === "high" || (s.radar_flags && s.radar_flags.length));

    $("resTitle").textContent = data.lecture_title || "المحاضرة المدمجة";
    const missing = (data.missingSlides || []).map((n) => safeInt(n, 0)).filter(Boolean);
    $("resMeta").textContent =
      `${slides.length} سلايد · ${redSlides.length} سلايد على رادار التريكات · ${(data.mcqs || []).length} سؤال امتحان` +
      formatTierStats(data.tierStats) +
      (missing.length ? ` · ⚠️ تعذر دمج السلايدات: ${missing.join("، ")}` : "") +
      (data.mcqError ? " · ⚠️ بنك الأسئلة فشل" : "");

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
    renderMcqs(data.mcqs || []);
  }

  function renderSlidesFeed() {
    if (!currentResult) return;
    const feed = $("slidesFeed");
    const mcqSec = $("mcqSection");

    if (activeFilter === "mcqs") {
      feed.hidden = true;
      $("radarSummary").hidden = true;
      mcqSec.hidden = false;
      return;
    }

    feed.hidden = false;
    const hasRed = (currentResult.slides || []).some(
      (s) => s.emphasis_level === "high" || (s.radar_flags && s.radar_flags.length)
    );
    $("radarSummary").hidden = !hasRed;
    const q = $("searchInput").value.trim().toLowerCase();
    const slides = currentResult.slides || [];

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

  function renderMcqs(mcqs) {
    mcqState = { answered: 0, correct: 0 };
    $("mcqScore").textContent = `0 / ${mcqs.length}`;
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

  $("searchInput").addEventListener("input", renderSlidesFeed);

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

  $("slidesFeed").addEventListener("click", (e) => {
    const btn = e.target.closest(".ts-btn");
    if (!btn) return;
    if (isDemo) return;
    const audioEl = $("audioEl");
    if (!audioEl.src || $("audioDock").hidden) return;
    audioEl.currentTime = Number(btn.dataset.seek || 0);
    audioEl.play().catch(() => {});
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

  updateKeyStatusUI();
  restoreSavedState();
})();
