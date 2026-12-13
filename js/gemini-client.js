/**
 * MIA Lecture Fusion v5.0 — Smart 3-Tier Engine (Google Free -> Google Paid -> OpenRouter)
 * 1. Transcription: Uses `gemini-transcribe-1` via Gemini Interactions API (`/v1beta/interactions`)
 *    - Up to 8 hours of audio in ONE single request (zero 8x token multiplication!).
 *    - True word-level timestamps (`timestamp_granularities: ["word"]`) grouped into exact
 *      [MM:SS] / [HH:MM:SS] paragraphs.
 *    - Native custom medical vocabulary (up to 1,000 terms) & automatic ar-EG / English code-switching.
 *    - Background execution + polling for long lectures (> 5 min or > 8 MB) so HTTP never times out.
 *    - True 8 MB chunked resumable upload to Gemini Files API (zero RAM, survives 100+ MB files).
 * 2. Fusion & MCQs: Upgraded off deprecated `gemini-2.5-flash` to `gemini-3.8-flash` (with
 *    `gemini-3.5-flash-lite` economical option) and OpenRouter `google/gemini-3.8-flash`.
 *    - Zero `thinkingBudget` anywhere: uses `thinkingLevel` (`low` / `minimal`) with clean HTTP 400 recovery.
 * 3. Smart 3-Tier Priority Router:
 *    - Strict priority: Tier 1 (Google Free) -> Tier 2 (Google Paid) -> Tier 3 (OpenRouter).
 *    - Automatic cooldown tracking on 429/503/402 so busy/exhausted tiers are bypassed immediately.
 *    - Parallel batch execution across all configured tiers for blazing speed.
 */
window.GeminiClient = (() => {
  const GOOGLE_BASE_URL = "https://generativelanguage.googleapis.com";
  const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
  // NOTE: do NOT send this as an "Api-Revision" request header. A custom header forces a
  // CORS preflight that Google's endpoint rejects, which made every browser call fail with
  // "TypeError: Failed to fetch" and silently push every run onto the Flash-Lite fallback.
  const INTERACTIONS_API_REVISION = "2026-05-20";
  let lastTranscribe1Error = "";

  const TRANSCRIBE_MODEL = "gemini-transcribe-1";
  const FLASH_MODEL = "gemini-3.8-flash";
  const FLASH_LITE_MODEL = "gemini-3.5-flash-lite";
  const DEFAULT_MODEL = FLASH_LITE_MODEL;
  const OPENROUTER_FLASH_MODEL = "google/gemini-3.8-flash";
  const OPENROUTER_LITE_MODEL = "google/gemini-3.5-flash";

  const SLIDES_PER_BATCH = 10;
  const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // Google Files API requires exact 8 MiB (8,388,608 B) granularity // 4 MB chunks: faster progress & resilient on mobile networks // 8 MB resumable upload chunk (Google spec multiple)
  const BACKGROUND_THRESHOLD_SEC = 300;       // > 5 min -> background: true + polling
  const BACKGROUND_THRESHOLD_BYTES = 8 * 1024 * 1024;

  const VERBATIM_DIRECT_AUDIO_SYSTEM = `You are a bilingual Egyptian medical lecture scribe producing clean, print-ready A4 study notes DIRECTLY from the lecture audio in ONE single pass.
CRITICAL RULES:
1. FIRST-PERSON VOICE (على لسان الدكتور/الدكتورة): Write EVERYTHING directly on the lecturer's own tongue in their natural Egyptian Arabic + English medical terminology. NEVER summarize in third-person (FORBIDDEN: "شرحت الدكتورة", "أشار الدكتور", "تحدثت المحاضرة عن").
2. ZERO OMISSION OF SCIENTIFIC CONTENT: Keep 100% of explanations, clinical examples, numbers, mechanisms, comparisons, and exam hints. Do NOT shrink or over-summarize.
3. EXACT VISUAL STRUCTURE: Divide the audio segment into logical topic sections with clear Arabic/bilingual titles. Inside each section use clean paragraphs ("p") and bullet/numbered lists ("ul"/"ol") when enumerating items.
4. BOLD ENGLISH MEDICAL TERMS: Wrap EVERY English medical term, parameter, device name, or acronym in **double asterisks** (e.g. **Exudate Amount**, **Microdeformation**, **NPWT**, **HVPC**).
5. TIMESTAMPS: Estimate the start [MM:SS] of each section relative to the start of THIS audio clip (00:00 = start of clip).
6. OUTPUT ONLY VALID JSON:
{
  "sections": [
    {
      "title": "عنوان القسم بالعربي (English Term)",
      "timestamp_sec": 0,
      "timestamp_label": "00:00",
      "blocks": [
        { "type": "p", "text": "كلام الدكتور على لسانه بالكامل مع **English Medical Terms** بولد..." },
        { "type": "ul", "items": ["نقطة أولى مع **Term**", "نقطة ثانية"] }
      ]
    }
  ]
}`;

  const FALLBACK_TRANSCRIPTION_SYSTEM = `You are an expert Medical & Physical Therapy Academic Transcriber.
Transcribe the provided lecture audio accurately.
RULES:
1. Keep ALL medical, anatomical, pathological, radiological, and biomechanical terms strictly in English, even when the lecturer speaks in Egyptian Arabic.
2. Write the lecturer's Arabic explanation naturally in clear Arabic/Egyptian Arabic with English medical terms inline.
3. Mark approximate timestamps like [MM:SS] (or [HH:MM:SS] over 1 hour) whenever the lecturer moves to a new point.
4. Preserve every exam hint ("مهم في الامتحان", "ركز هنا", "بتيجي MCQ"), clinical pearl, repetition, and comparison.
5. Zero hallucination: transcribe only what is actually spoken.`;

  const BATCH_FUSION_SYSTEM = `You are a Senior Medical Educator building "Lecture Fusion + Doctor's Emphasis Radar" for Physical Therapy & Medical students.
You receive:
1. A batch of official lecture slides (some as extracted text, and some as attached JPEG images for scanned/visual/diagram slides — read every attached slide image carefully!).
2. The relevant portion of the doctor's bilingual audio transcript for this batch with accurate [MM:SS] / [HH:MM:SS] timestamps.

Return ONLY valid JSON for the exact slides in this batch matching this schema:
{
  "slides": [
    {
      "slide_number": 1,
      "title": "Short slide title (English or bilingual)",
      "timestamp_sec": 0,
      "timestamp_label": "00:00",
      "emphasis_level": "high | medium | none",
      "radar_flags": [
        {
          "type": "off_slide | explicit_alert | repeated | contrast",
          "badge": "مش في السلايد | تنبيه امتحان | تكرار مقصود | مقارنة هامة",
          "quote": "Short clear Arabic+English statement of the exact trap/point the doctor emphasized",
          "why_it_matters": "1 concise sentence explaining why this is high-yield for exams"
        }
      ],
      "doctor_explanation": "Clear, natural Egyptian/Clear Arabic explanation merging what the doctor said on this slide. Keep ALL medical terms in English wrapped in **Term** so the UI highlights them."
    }
  ]
}

STRICT RULES:
- Return an entry for EVERY slide_number in this batch, in exact order.
- Reserve "emphasis_level": "high" ONLY for slides that genuinely have exam alerts, repeated emphasis, critical comparisons, or important doctor explanations NOT written on the slide. Do NOT mark every slide red.
- If a slide has an attached image, read the text/diagrams/radiology visuals directly from the image. Never invent content not in the slide or transcript.
- Set "timestamp_sec"/"timestamp_label" strictly from the exact [MM:SS] / [HH:MM:SS] timestamps present in the provided transcript.
- If a slide is purely a References / Bibliography list OR belongs to a chapter the lecturer explicitly stated is NOT covered in this lecture, set "skipped": true so it is cleanly excluded from the study PDF.`;

  const VERBATIM_FORMAT_SYSTEM = `You are an expert Bilingual Medical Lecture Editor preparing clean, publication-grade Egyptian Arabic + English study notes directly in the lecturer's OWN VOICE (على لسان الدكتور/الدكتورة بالمللي).

CRITICAL RULES — FOLLOW STRICTLY:
1. FIRST-PERSON VERBATIM VOICE (على لسان المحاضر):
   - Preserve the lecturer's actual spoken Egyptian Arabic / Arabic phrasing, examples, clinical analogies, and flow in FIRST PERSON ("أول حاجة هنتكلم عليها...", "أنا بشرح إن...", "بنعمل فيها...", "عندي أول حاجة...").
   - NEVER rewrite in third person! NEVER write "شرحت الدكتورة...", "نبهت الدكتورة...", or "السلايد بتوضح..." — write directly as the lecturer speaking!
   - NEVER summarize away or compress scientific explanations, numbers, clinical examples, or mechanisms. Keep 100% of the educational content intact, just cleaned up from stutters/umms and arranged into readable paragraphs and lists.
2. BILINGUAL MEDICAL TERMS:
   - Keep EVERY medical, anatomical, pathological, device, and clinical term strictly in English wrapped in **Term** (e.g., **Exudate Amount**, **Wound healing**, **Microfluidic Eyecare System**, **HVPC**).
3. CLEAN ORGANIZATION:
   - Group the transcript into logical topic sections with clear bilingual Arabic + English section titles (e.g., "تعريف كمية إفرازات الجرح (Exudate Amount)" or "طرق التقييم (Assessment of Wound Exudate)").
   - Use "p" blocks for flowing explanation paragraphs (2–4 sentences each, easy to scan).
   - Use "ol" blocks when the lecturer enumerates numbered points/steps/reasons.
   - Use "ul" blocks for bulleted lists, classifications, or Q&A exchanges (e.g., "**الدكتورة:** ...").
   - Set "timestamp_sec" and "timestamp_label" on each section from the exact [MM:SS] / [HH:MM:SS] timestamp where that topic starts in the provided transcript segment.
4. RETURN ONLY VALID JSON matching this exact schema:
{
  "sections": [
    {
      "title": "عنوان عربي واضح (English Medical Title)",
      "timestamp_sec": 0,
      "timestamp_label": "00:00",
      "blocks": [
        { "type": "p", "text": "فقرة شرح مباشرة على لسان المحاضر مع **English Terms**..." },
        { "type": "ol", "items": ["النقطة الأولى مع **Term**.", "النقطة الثانية..."] },
        { "type": "ul", "items": ["نقطة فرعية مع **Term**."] }
      ]
    }
  ]
}`;

  const MCQ_SYSTEM = `You are a Senior Medical Exam Writer.
Based strictly on the provided fused lecture summary and Doctor's Emphasis Radar points, generate 8 high-yield clinical Multiple Choice Questions (MCQs).
Return ONLY valid JSON:
{
  "summary_line": "1 short Arabic sentence summarizing the main clinical focus of the lecture",
  "mcqs": [
    {
      "question": "Clinical vignette or high-yield MCQ in English",
      "options": ["A) ...", "B) ...", "C) ...", "D) ..."],
      "answer_index": 0,
      "rationale": "Concise Arabic+English explanation of why the correct option is right"
    }
  ]
}`;

  function parseJsonSafely(raw) {
    const cleaned = String(raw || "")
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```$/i, "")
      .trim();
    try {
      return JSON.parse(cleaned);
    } catch (e) {
      const first = cleaned.indexOf("{");
      const last = cleaned.lastIndexOf("}");
      if (first !== -1 && last > first) {
        return JSON.parse(cleaned.slice(first, last + 1));
      }
      throw e;
    }
  }

  function isAbortError(err, signal) {
    return (err && err.name === "AbortError") || (signal && signal.aborted);
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const err = new Error("تم إلغاء العملية.");
        err.name = "AbortError";
        reject(err);
        return;
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        const err = new Error("تم إلغاء العملية.");
        err.name = "AbortError";
        reject(err);
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  function formatTimestamp(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
    }
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function parseOffsetSeconds(offsetVal) {
    if (typeof offsetVal === "number" && Number.isFinite(offsetVal)) return Math.max(0, offsetVal);
    const str = String(offsetVal || "").trim();
    if (!str) return null;
    const match = str.match(/^(\d+(?:\.\d+)?)s?$/i);
    if (match) return Math.max(0, parseFloat(match[1]));
    return null;
  }

  /**
   * Parse raw Interactions API response from `gemini-transcribe-1`:
   * Extracts `word_info` annotations (with exact `start_offset` like "12.4s")
   * and groups words into clean ~25-second timestamped paragraphs.
   * Falls back to plain text from `steps[].content[].text` if no word_info exists.
   */
  function parseTranscribeInteractionResponse(interaction, paragraphIntervalSec = 15, timeOffsetSec = 0) {
    const words = [];
    const textChunks = [];

    const collectContentItem = (item) => {
      if (!item || typeof item !== "object") return;
      if (item.type === "word_info" && typeof item.text === "string") {
        const startSec = parseOffsetSeconds(item.start_offset);
        words.push({ text: item.text, startSec });
        return;
      }
      if (typeof item.text === "string" && item.text.trim()) {
        textChunks.push(item.text.trim());
      }
      const annotations = Array.isArray(item.annotations) ? item.annotations : [];
      for (const ann of annotations) {
        if (ann && ann.type === "word_info" && typeof ann.text === "string") {
          const startSec = parseOffsetSeconds(ann.start_offset);
          words.push({ text: ann.text, startSec });
        }
      }
    };

    const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
    for (const step of steps) {
      const contents = Array.isArray(step?.content) ? step.content : [];
      for (const item of contents) collectContentItem(item);
    }

    // Also support SDK-style `outputs` array if returned by REST gateway
    if (!words.length && Array.isArray(interaction?.outputs)) {
      for (const out of interaction.outputs) collectContentItem(out);
    }
    if (!words.length && !textChunks.length && typeof interaction?.output_text === "string") {
      textChunks.push(interaction.output_text.trim());
    }

    const timedWords = words.filter((w) => w.startSec !== null && w.text.trim());
    if (timedWords.length) {
      const paragraphs = [];
      let currentStart = timedWords[0].startSec;
      let buf = [];
      for (const w of timedWords) {
        if (buf.length && w.startSec - currentStart >= paragraphIntervalSec) {
          paragraphs.push(`[${formatTimestamp(currentStart + timeOffsetSec)}] ${buf.join(" ").replace(/\s+([.,،؛:!?؟])/g, "$1")}`);
          currentStart = w.startSec;
          buf = [w.text.trim()];
        } else {
          buf.push(w.text.trim());
        }
      }
      if (buf.length) {
        paragraphs.push(`[${formatTimestamp(currentStart + timeOffsetSec)}] ${buf.join(" ").replace(/\s+([.,،؛:!?؟])/g, "$1")}`);
      }
      return {
        transcript: paragraphs.join("\n\n"),
        wordCount: timedWords.length,
        hasWordTimestamps: true
      };
    }

    const fallbackText = textChunks.join("\n\n").trim();
    return {
      transcript: fallbackText,
      wordCount: fallbackText ? fallbackText.split(/\s+/).length : 0,
      hasWordTimestamps: false
    };
  }

  // ---- Smart 3-Tier Router (Priority: Google Free -> Google Paid -> OpenRouter) ----
  function createTierRouter(keyConfig) {
    const tiers = [];
    const freeKey = (keyConfig?.googleFreeKey || "").trim();
    const paidKey = (keyConfig?.googlePaidKey || "").trim();
    const orKey = (keyConfig?.openRouterKey || "").trim();

    if (freeKey.length > 10) {
      tiers.push({ id: "google_free", label: "Google Free", provider: "google", key: freeKey, priority: 1, cooldownUntil: 0 });
    }
    if (paidKey.length > 10) {
      tiers.push({ id: "google_paid", label: "Google Paid", provider: "google", key: paidKey, priority: 2, cooldownUntil: 0 });
    }
    if (orKey.length > 10) {
      tiers.push({ id: "openrouter", label: "OpenRouter", provider: "openrouter", key: orKey, priority: 3, cooldownUntil: 0 });
    }

    const stats = { google_free: 0, google_paid: 0, openrouter: 0 };
    const usage = {
      google_free: { inputTokens: 0, outputTokens: 0 },
      google_paid: { inputTokens: 0, outputTokens: 0 },
      openrouter: { inputTokens: 0, outputTokens: 0 }
    };

    function getOrderedTiers(allowOpenRouter = true, preferSlotOffset = 0) {
      const eligible = allowOpenRouter ? tiers : tiers.filter((t) => t.provider === "google");
      const now = Date.now();
      const healthy = eligible.filter((t) => t.cooldownUntil <= now);
      const cooling = eligible
        .filter((t) => t.cooldownUntil > now)
        .sort((a, b) => a.cooldownUntil - b.cooldownUntil);

      // Strict priority when preferSlotOffset === 0 (Free -> Paid -> OpenRouter).
      // For parallel batch workers > 0, spread across healthy tiers while keeping
      // Tier 1 first for the primary worker so Free quota is always utilized first!
      let orderedHealthy = [...healthy];
      if (preferSlotOffset > 0 && orderedHealthy.length > 1) {
        const shift = preferSlotOffset % orderedHealthy.length;
        orderedHealthy = [...orderedHealthy.slice(shift), ...orderedHealthy.slice(0, shift)];
      }
      return [...orderedHealthy, ...cooling];
    }

    function markCooldown(tier, ms) {
      tier.cooldownUntil = Math.max(tier.cooldownUntil, Date.now() + ms);
    }

    function recordSuccess(tier, tokenUsage) {
      tier.cooldownUntil = 0;
      stats[tier.id] = (stats[tier.id] || 0) + 1;
      if (tokenUsage && usage[tier.id]) {
        usage[tier.id].inputTokens += Number(tokenUsage.inputTokens || 0);
        usage[tier.id].outputTokens += Number(tokenUsage.outputTokens || 0);
      }
    }

    return { tiers, stats, usage, getOrderedTiers, markCooldown, recordSuccess };
  }

  function retryAfterMs(res, fallbackMs) {
    const header = res && res.headers ? res.headers.get("Retry-After") : null;
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30000);
      const dateMs = Date.parse(header) - Date.now();
      if (Number.isFinite(dateMs) && dateMs > 0) return Math.min(dateMs, 30000);
    }
    return fallbackMs;
  }

  /**
   * Test a single provider key (Google AI Studio AQ./AIza OR OpenRouter sk-or-...)
   */
  async function testProviderKey(provider, apiKey) {
    const key = (apiKey || "").trim();
    if (!key) return { ok: false, message: "لم يتم إدخال مفتاح" };
    try {
      if (provider === "openrouter") {
        const res = await fetch(`${OPENROUTER_BASE_URL}/auth/key`, {
          headers: { Authorization: `Bearer ${key}` }
        });
        if (res.ok) return { ok: true, message: "✅ مفتاح OpenRouter شغال وجاهز" };
        const errData = await res.json().catch(() => ({}));
        const msg = errData?.error?.message || `خطأ HTTP ${res.status}`;
        return { ok: false, message: `❌ ${msg}` };
      }
      const res = await fetch(`${GOOGLE_BASE_URL}/v1beta/models/${FLASH_MODEL}`, {
        headers: { "x-goog-api-key": key }
      });
      if (res.ok) return { ok: true, message: "✅ مفتاح جوجل شغال وجاهز (Gemini 3.8 + Transcribe 1)" };
      const errData = await res.json().catch(() => ({}));
      const msg = errData?.error?.message || `خطأ HTTP ${res.status}`;
      return { ok: false, message: `❌ ${msg}` };
    } catch {
      return { ok: false, message: "❌ تعذر الاتصال بالسيرفر (تحقق من الإنترنت)" };
    }
  }

  /**
   * Ask the Files API how many bytes it actually committed. Returns null when the
   * answer cannot be read, so callers can fall back to a plain retry.
   */
  async function queryUploadOffset(uploadUrl, signal) {
    try {
      const res = await fetch(uploadUrl, {
        method: "POST",
        signal,
        headers: { "X-Goog-Upload-Command": "query" }
      });
      const received = res.headers.get("X-Goog-Upload-Size-Received");
      if (res.status === 200) {
        let json = null;
        try { json = await res.json(); } catch (_) {}
        return { size: Number(received) || 0, finalized: true, json };
      }
      if (received !== null && received !== undefined && received !== "") {
        return { size: Number(received), finalized: false, json: null };
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  /** Non-final chunks must start on a chunk boundary; round a resumed offset down to one. */
  function alignToChunk(offset, chunkSize) {
    if (!Number.isFinite(offset) || offset <= 0) return 0;
    const size = chunkSize || UPLOAD_CHUNK_BYTES;
    const rem = offset % size;
    return rem === 0 ? offset : offset - rem;
  }

  /**
   * True 8 MB Chunked Resumable Upload to Gemini Files API (supports up to 2 GB / 8 hours).
   */
  async function uploadToGeminiFiles(blob, mimeType, displayName, apiKey, signal, onUploadProgress) {
    let effectiveMime = mimeType || "audio/mpeg";
    const postInit = (type) => fetch(`${GOOGLE_BASE_URL}/upload/v1beta/files`, {
      method: "POST",
      signal,
      headers: {
        "x-goog-api-key": apiKey,
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(blob.size),
        "X-Goog-Upload-Header-Content-Type": type,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ file: { display_name: displayName } })
    });

    let initRes = await postInit(effectiveMime);
    if (!initRes.ok && initRes.status === 400 && /m4a|mp4/i.test(String(effectiveMime))) {
      // Google's docs list audio/m4a, but some routes reject it. One retry with the
      // other label covers both without betting the whole run on either guess.
      const altMime = /m4a/i.test(effectiveMime) ? "audio/mp4" : "audio/m4a";
      const altRes = await postInit(altMime);
      if (altRes.ok) {
        initRes = altRes;
        effectiveMime = altMime;
      }
    }

    if (!initRes.ok) {
      const err = await initRes.text().catch(() => "");
      const e = new Error(`Files API init failed (${initRes.status}): ${err}`);
      e.status = initRes.status;
      throw e;
    }

    const uploadUrl = initRes.headers.get("X-Goog-Upload-URL");
    if (!uploadUrl) throw new Error("لم يتم استلام رابط الرفع من Gemini Files API.");

    const granHeader = Number(initRes.headers.get("X-Goog-Upload-Chunk-Granularity") || 0);
    const granularity = (Number.isFinite(granHeader) && granHeader > 0) ? granHeader : UPLOAD_CHUNK_BYTES;
    const chunkSize = Math.max(granularity, Math.ceil(UPLOAD_CHUNK_BYTES / granularity) * granularity);

    let offset = 0;
    let finalRes = null;
    let finalJson = null;
    let resumes = 0;
    const MAX_RESUMES = 8;
    while (offset < blob.size) {
      const end = Math.min(blob.size, offset + chunkSize);
      const isLast = end >= blob.size;
      const slice = blob.slice(offset, end);
      const command = isLast ? "upload, finalize" : "upload";

      let chunkRes = null;
      let chunkErr = null;
      const chunkStartMs = Date.now();
      for (let attempt = 0; attempt < 4; attempt++) {
        const chunkCtrl = new AbortController();
        const onParentAbort = () => chunkCtrl.abort();
        if (signal) {
          if (signal.aborted) throw new DOMException("Aborted", "AbortError");
          signal.addEventListener("abort", onParentAbort, { once: true });
        }
        const chunkTimer = setTimeout(() => chunkCtrl.abort(), 90000); // 90s per-chunk stall guard for 8 MiB chunks
        try {
          chunkRes = await fetch(uploadUrl, {
            method: "POST",
            signal: chunkCtrl.signal,
            headers: {
              "X-Goog-Upload-Offset": String(offset),
              "X-Goog-Upload-Command": command
            },
            body: slice
          });
          clearTimeout(chunkTimer);
          if (signal) signal.removeEventListener("abort", onParentAbort);
          if (chunkRes.ok) {
            chunkErr = null;
            break;
          }
          const errText = await chunkRes.text().catch(() => "");
          chunkErr = new Error(`Files API upload failed (${chunkRes.status}): ${errText}`);
          chunkErr.status = chunkRes.status;
          if (chunkRes.status === 429 || chunkRes.status >= 500 || chunkRes.status === 408) {
            if (attempt < 3) {
              await sleep(retryAfterMs(chunkRes, 2000 * (attempt + 1)), signal);
              continue;
            }
          }
          break;
        } catch (err) {
          clearTimeout(chunkTimer);
          if (signal) signal.removeEventListener("abort", onParentAbort);
          if (isAbortError(err, signal)) throw err;
          chunkErr = new Error("انقطع أو تباطأ الاتصال أثناء رفع جزء من الملف الصوتي — جاري إعادة المحاولة.");
          if (attempt < 3) {
            await sleep(2000 * (attempt + 1), signal);
            continue;
          }
        }
      }
      if (chunkErr) {
        // Ask Google where it actually stopped, then continue from there. Never re-send blind.
        const q = await queryUploadOffset(uploadUrl, signal);
        if (q && q.finalized) {
          const doneFile = (q.json && (q.json.file || q.json)) || null;
          if (doneFile && doneFile.uri) {
            finalJson = doneFile;
            break;
          }
        }
        if (q && Number.isFinite(q.size) && q.size >= 0) {
          resumes++;
          if (resumes > MAX_RESUMES) {
            throw new Error(`الرفع فشل بعد ${MAX_RESUMES} محاولات استئناف. آخر خطأ: ${chunkErr.message}`);
          }
          offset = alignToChunk(q.size, chunkSize);
          if (onUploadProgress) onUploadProgress(offset, blob.size, 0);
          await sleep(800, signal);
          continue;
        }
        throw chunkErr;
      }

      const chunkSec = Math.max(0.05, (Date.now() - chunkStartMs) / 1000);
      const speedBps = (end - offset) / chunkSec;
      offset = end;
      if (onUploadProgress) onUploadProgress(offset, blob.size, speedBps);
      if (isLast) finalRes = chunkRes;
    }

    let fileObj = finalJson;
    if (!fileObj) {
      if (!finalRes) throw new Error("لم تكتمل عملية رفع الملف الصوتي.");
      const data = await finalRes.json();
      fileObj = data.file || data;
    }
    if (fileObj && !fileObj.mimeType) fileObj.mimeType = effectiveMime;

    // Poll until ACTIVE (cap ~8 minutes for 100+ MB files)
    const POLL_INTERVAL_MS = 3000;
    const MAX_POLLS = 160;
    let attempts = 0;
    while (fileObj.state !== "ACTIVE") {
      if (fileObj.state === "FAILED") {
        throw new Error("فشل معالجة الملف الصوتي على سيرفر جوجل. جرّب صيغة أخرى أو أعد الرفع.");
      }
      if (attempts >= MAX_POLLS) {
        throw new Error("طال انتظار تجهيز الملف الصوتي على سيرفر جوجل (أكثر من 8 دقائق).");
      }
      await sleep(POLL_INTERVAL_MS, signal);
      attempts++;
      const checkRes = await fetch(`${GOOGLE_BASE_URL}/v1beta/${fileObj.name}`, {
        signal,
        headers: { "x-goog-api-key": apiKey }
      });
      if (checkRes.ok) {
        fileObj = await checkRes.json();
      } else if (checkRes.status === 404) {
        throw new Error("اختفى الملف الصوتي من سيرفر جوجل أثناء التجهيز.");
      }
    }
    return fileObj;
  }

  async function deleteGeminiFile(fileName, apiKey) {
    if (!fileName) return;
    try {
      await fetch(`${GOOGLE_BASE_URL}/v1beta/${fileName}`, {
        method: "DELETE",
        headers: { "x-goog-api-key": apiKey }
      });
    } catch (_) {}
  }

  async function cancelInteraction(interactionId, apiKey) {
    if (!interactionId) return;
    try {
      await fetch(`${GOOGLE_BASE_URL}/v1beta/interactions/${encodeURIComponent(interactionId)}/cancel`, {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey
        }
      });
    } catch (_) {}
  }

  /**
   * Call `gemini-transcribe-1` via Gemini Interactions API (`/v1beta/interactions`).
   * Uses `background: true` + polling for long audio so 2-hour/8-hour recordings never
   * hit browser HTTP timeouts, and extracts exact word-level timestamps!
   */
  async function runGeminiTranscribeInteraction(uploaded, mimeType, durationSec, customVocab, apiKey, signal, onPoll, timeOffsetSec = 0) {
    const vocabList = String(customVocab || "")
      .split(/[,،\n]+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 1000);

    const useBackground =
      (durationSec && durationSec > BACKGROUND_THRESHOLD_SEC) ||
      (uploaded.sizeBytes && Number(uploaded.sizeBytes) > BACKGROUND_THRESHOLD_BYTES);

    const transcriptionConfig = {
      language_codes: [], // automatic detection + seamless ar-EG / English code-switching
      mode: {
        type: "verbatim",
        timestamp_granularities: ["word"]
      }
    };
    if (vocabList.length) {
      transcriptionConfig.custom_vocabulary = vocabList;
    }

    const body = {
      model: TRANSCRIBE_MODEL,
      input: [
        {
          type: "audio",
          uri: uploaded.uri,
          mime_type: uploaded.mimeType || mimeType
        }
      ],
      generation_config: {
        transcription_config: transcriptionConfig
      }
    };
    if (useBackground) {
      body.background = true;
    }

    const createRes = await fetch(`${GOOGLE_BASE_URL}/v1beta/interactions`, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify(body)
    });

    if (!createRes.ok) {
      const errBody = await createRes.json().catch(() => ({}));
      const msg = errBody?.error?.message || `Interactions API HTTP ${createRes.status}`;
      const e = new Error(msg);
      e.status = createRes.status;
      throw e;
    }

    let interaction = await createRes.json();
    const interactionId = interaction?.id;

    // Poll until terminal state if running in background / in_progress
    if (interaction?.status === "in_progress" && interactionId) {
      const POLL_MS = 4000;
      const MAX_POLLS = 225; // up to 15 minutes for multi-hour audio
      let polls = 0;
      try {
        while (interaction.status === "in_progress") {
          if (polls >= MAX_POLLS) {
            throw new Error("طال انتظار تفريغ المحاضرة على سيرفر جوجل (أكثر من 15 دقيقة).");
          }
          await sleep(POLL_MS, signal);
          polls++;
          if (onPoll) onPoll(polls * (POLL_MS / 1000));

          const pollRes = await fetch(`${GOOGLE_BASE_URL}/v1beta/interactions/${encodeURIComponent(interactionId)}`, {
            signal,
            headers: {
              "x-goog-api-key": apiKey
            }
          });
          if (pollRes.ok) {
            interaction = await pollRes.json();
          } else if (pollRes.status === 404 || pollRes.status === 401 || pollRes.status === 403) {
            const errBody = await pollRes.json().catch(() => ({}));
            const e = new Error(errBody?.error?.message || `Interactions poll HTTP ${pollRes.status}`);
            e.status = pollRes.status;
            throw e;
          }
          // Transient 5xx/429 during polling: keep polling
        }
      } catch (err) {
        if (isAbortError(err, signal)) {
          await cancelInteraction(interactionId, apiKey);
        }
        throw err;
      }
    }

    if (interaction?.status && interaction.status !== "completed") {
      const errDetail = interaction?.errors ? JSON.stringify(interaction.errors) : interaction.status;
      throw new Error(`فشل تفريغ Gemini Transcribe 1 (${errDetail}).`);
    }

    const parsed = parseTranscribeInteractionResponse(interaction, 15, timeOffsetSec);
    if (!parsed.transcript) {
      throw new Error("رجع التفريغ فارغاً من Gemini Transcribe 1.");
    }
    return parsed;
  }

  /**
   * Single-Upload 8-Hour Transcription via `gemini-transcribe-1` (Interactions API).
   * Priority: Tier 1 (Google Free) -> Tier 2 (Google Paid).
   * Zero chunking, zero 8x audio token duplication, exact word-level timestamps!
   */
  function shiftTranscriptTimestamps(text, offsetSec) {
    if (!offsetSec || offsetSec <= 0) return text;
    return String(text || "").replace(/\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/g, (_, a, b, c) => {
      const sec = c !== undefined ? Number(a) * 3600 + Number(b) * 60 + Number(c) : Number(a) * 60 + Number(b);
      return `[${formatTimestamp(sec + offsetSec)}]`;
    });
  }

  async function transcribeSingleAudioBlob(blob, mimeType, durationSec, offsetSec, displayName, options, onProgress, signal, tierSlotOffset = 0, sessionState = null) {
    const router = options.router || createTierRouter(options.keyConfig);
    const googleTiers = router.getOrderedTiers(false, tierSlotOffset);
    if (!googleTiers.length) {
      throw new Error("يرجى إدخال مفتاح Google Gemini API واحد على الأقل (المجاني أو المدفوع) لتفريغ الصوت.");
    }
    const customVocab = options.customVocab || "";
    // On fallback, ALWAYS prefer fast FLASH_LITE_MODEL with minimal thinking so 2-hour audio never stalls!
    const fastFallbackModel = FLASH_LITE_MODEL;
    const directVerbatim = !!options.directVerbatimOnFallback;
    const filterChatter = options.filterChatter !== false;

    let lastError = null;
    for (const tier of googleTiers) {
      let uploaded = null;
      try {
        if (onProgress) {
          onProgress({ phase: "upload", tierLabel: tier.label, uploadPct: 0, uploadedBytes: 0, totalBytes: blob.size, speedBps: 0 });
        }
        uploaded = await uploadToGeminiFiles(
          blob,
          mimeType,
          displayName,
          tier.key,
          signal,
          (uploadedBytes, totalBytes, speedBps) => {
            if (onProgress) {
              onProgress({
                phase: "upload",
                tierLabel: tier.label,
                uploadPct: Math.round((uploadedBytes / Math.max(1, totalBytes)) * 100),
                uploadedBytes,
                totalBytes,
                speedBps: speedBps || 0
              });
            }
          }
        );

        const skipT1 = !!(sessionState && sessionState.skipTranscribe1);
        if (!skipT1) {
          if (onProgress) {
            onProgress({ phase: "transcribe", tierLabel: tier.label, model: TRANSCRIBE_MODEL, elapsedSec: 0 });
          }
          try {
            const parsed = await runGeminiTranscribeInteraction(
              uploaded,
              mimeType,
              durationSec,
              customVocab,
              tier.key,
              signal,
              (elapsedSec) => {
                if (onProgress) {
                  onProgress({ phase: "transcribe", tierLabel: tier.label, model: TRANSCRIBE_MODEL, elapsedSec });
                }
              },
              offsetSec
            );
            router.recordSuccess(tier);
            return {
              transcript: parsed.transcript,
              sections: null,
              wordCount: parsed.wordCount,
              hasWordTimestamps: parsed.hasWordTimestamps,
              usedModel: TRANSCRIBE_MODEL,
              usedTierLabel: tier.label,
              fellBackToFlash: false
            };
          } catch (transcribeErr) {
            if (isAbortError(transcribeErr, signal)) throw transcribeErr;
            if (transcribeErr.status === 429 || transcribeErr.status === 401 || transcribeErr.status === 403 || transcribeErr.status === 402) {
              router.markCooldown(tier, transcribeErr.status === 429 ? 45000 : 600000);
              throw transcribeErr;
            }
            const stCode = Number(transcribeErr && transcribeErr.status) || 0;
            lastTranscribe1Error = `HTTP ${stCode || "—"} · ${String((transcribeErr && transcribeErr.message) || transcribeErr).slice(0, 240)}`;
            // Circuit breaker: only a non-retryable failure means Transcribe 1 is really
            // unavailable. A 429 / 5xx / network drop must not skip it for the whole lecture.
            const brStatus = Number(transcribeErr && transcribeErr.status) || 0;
            const brRetryable = brStatus === 0 || brStatus === 408 || brStatus === 429 || brStatus >= 500;
            if (sessionState && !brRetryable) sessionState.skipTranscribe1 = true;
            console.warn("Gemini Transcribe 1 unavailable, switching all parts to Turbo Flash-Lite:", transcribeErr);
          }
        }

        // ---- Fast Fallback via Gemini 3.5 Flash-Lite (minimal thinking) ----
        if (onProgress) {
          onProgress({
            phase: "transcribe",
            tierLabel: tier.label,
            model: fastFallbackModel,
            elapsedSec: 0,
            fellBackToFlash: true,
            singlePass: directVerbatim
          });
        }
        const vocabLine = customVocab.trim() ? `\nIMPORTANT MEDICAL VOCABULARY: ${customVocab.trim()}` : "";

        if (directVerbatim) {
          // TURBO SINGLE-PASS: Audio -> Ready-to-print First-Person Sections JSON directly (cuts AI time in HALF!)
          const chatterRule = filterChatter
            ? "Skip pure off-topic Zoom/classroom logistics ('الشاشة ظاهرة؟', attendance), keeping 100% of medical teaching verbatim in first person."
            : "Keep ALL discussions and Q&A verbatim in first person.";
          const directPayload = {
            systemInstruction: { parts: [{ text: VERBATIM_DIRECT_AUDIO_SYSTEM }] },
            contents: [
              {
                role: "user",
                parts: [
                  { fileData: { mimeType: uploaded.mimeType || mimeType, fileUri: uploaded.uri } },
                  { text: `Transcribe and organize this entire medical lecture audio segment DIRECTLY into clean first-person study sections JSON.\nCHATTER POLICY: ${chatterRule}${vocabLine}` }
                ]
              }
            ],
            generationConfig: {
              temperature: 0.15,
              maxOutputTokens: 32768,
              responseMimeType: "application/json",
              thinkingConfig: { thinkingLevel: "minimal" }
            }
          };
          const jsonText = await callGoogleGenerateContent(tier.key, fastFallbackModel, directPayload, signal);
          router.recordSuccess(tier, callGoogleGenerateContent._lastUsage);
          try {
            const parsed = parseJsonSafely(jsonText);
            if (parsed && Array.isArray(parsed.sections) && parsed.sections.length) {
              const shiftedSections = parsed.sections.map((sec) => {
                const rawSec = Math.max(0, Number(sec.timestamp_sec) || 0);
                const totalSec = Math.round(rawSec + (offsetSec || 0));
                return {
                  ...sec,
                  timestamp_sec: totalSec,
                  timestamp_label: formatTimestamp(totalSec)
                };
              });
              const plainTranscript = shiftedSections
                .map((s) => `[${s.timestamp_label}] ${s.title}\n` + (s.blocks || []).map((b) => b.type === "p" ? b.text : (b.items || []).join("\n")).join("\n"))
                .join("\n\n");
              return {
                transcript: plainTranscript,
                sections: shiftedSections,
                wordCount: plainTranscript.split(/\s+/).length,
                hasWordTimestamps: false,
                usedModel: fastFallbackModel,
                usedTierLabel: tier.label,
                fellBackToFlash: true,
                singlePass: true
              };
            }
          } catch (parseErr) {
            console.warn("Direct verbatim JSON parse fallback to raw text:", parseErr);
          }
          // If JSON parse failed, still preserve raw text cleanly
          const shiftedRaw = shiftTranscriptTimestamps(jsonText, offsetSec);
          return {
            transcript: shiftedRaw,
            sections: null,
            wordCount: shiftedRaw.split(/\s+/).length,
            hasWordTimestamps: false,
            usedModel: fastFallbackModel,
            usedTierLabel: tier.label,
            fellBackToFlash: true,
            singlePass: false
          };
        }

        // Standard fast transcript fallback (for Slide Fusion mode)
        const flashPayload = {
          systemInstruction: { parts: [{ text: FALLBACK_TRANSCRIPTION_SYSTEM }] },
          contents: [
            {
              role: "user",
              parts: [
                { fileData: { mimeType: uploaded.mimeType || mimeType, fileUri: uploaded.uri } },
                { text: `Transcribe this entire medical lecture segment accurately with [MM:SS] timestamps.${vocabLine}` }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 65536,
            thinkingConfig: { thinkingLevel: "minimal" }
          }
        };
        const rawText = await callGoogleGenerateContent(tier.key, fastFallbackModel, flashPayload, signal);
        router.recordSuccess(tier, callGoogleGenerateContent._lastUsage);
        return {
          transcript: shiftTranscriptTimestamps(rawText, offsetSec),
          sections: null,
          wordCount: rawText.split(/\s+/).length,
          hasWordTimestamps: false,
          usedModel: fastFallbackModel,
          usedTierLabel: tier.label,
          fellBackToFlash: true,
          singlePass: false
        };
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        lastError = err;
        if (err.status === 429 || err.status === 503) {
          router.markCooldown(tier, 45000);
        } else if (err.status === 401 || err.status === 403 || err.status === 402) {
          router.markCooldown(tier, 600000);
        }
      } finally {
        if (uploaded) await deleteGeminiFile(uploaded.name, tier.key);
      }
    }
    throw lastError || new Error("فشل تفريغ الصوت على جميع مفاتيح جوجل المتاحة.");
  }

  /**
   * Transcribe audio via `gemini-transcribe-1` (or Turbo Single-Pass Flash-Lite fallback):
   * - If audioPack.parts has multiple ~16 MB parts, runs up to 4 PARALLEL workers across Free + Paid!
   * - Circuit breaker skips Transcribe 1 on parts 2..N if unavailable on Part 1.
   * - In verbatim_notes mode on fallback, produces formatted sections in ONE single pass (50% faster!).
   */
  /**
   * Parts are cut with a ~3s overlap, so the same words appear at the start of the next
   * part. Drop that duplication when it is an exact run of 6+ words; otherwise keep the
   * text untouched (never guess).
   */
  function joinPartsTrimmingOverlap(parts, minRun) {
    const need = minRun || 6;
    const norm = (w) => String(w).replace(/[.,،؛:!?؟"'«»()\[\]]/g, "").toLowerCase();
    let out = "";
    let prevTail = [];
    for (const raw of parts) {
      const text = String(raw || "").trim();
      if (!text) continue;
      const words = text.split(/\s+/);
      let drop = 0;
      if (prevTail.length) {
        const head = words.slice(0, Math.min(40, words.length)).map(norm);
        const tail = prevTail.map(norm);
        for (let n = Math.min(tail.length, head.length, 40); n >= need; n--) {
          let match = true;
          for (let i = 0; i < n; i++) {
            if (tail[tail.length - n + i] !== head[i]) { match = false; break; }
          }
          if (match) { drop = n; break; }
        }
      }
      const kept = drop ? words.slice(drop) : words;
      out = out ? out + "\n\n" + kept.join(" ") : kept.join(" ");
      prevTail = kept.slice(-40);
    }
    return out;
  }

  async function transcribeLectureAudio(audioPack, options, onProgress, signal) {
    const router = options.router || createTierRouter(options.keyConfig);
    const googleTiers = router.getOrderedTiers(false, 0);
    if (!googleTiers.length) {
      throw new Error("يرجى إدخال مفتاح Google Gemini API واحد على الأقل (المجاني أو المدفوع) لتفريغ الصوت.");
    }

    const sessionState = { skipTranscribe1: false };
    const parts = Array.isArray(audioPack.parts) && audioPack.parts.length > 1 ? audioPack.parts : null;
    if (!parts) {
      let singleRes = null;
      let singleErr = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          singleRes = await transcribeSingleAudioBlob(
            audioPack.blob,
            audioPack.mimeType || "audio/mpeg",
            audioPack.durationSec || null,
            0,
            "mia_lecture_audio",
            options,
            onProgress,
            signal,
            attempt,
            sessionState
          );
          singleErr = null;
          break;
        } catch (err) {
          if (isAbortError(err, signal)) throw err;
          singleErr = err;
          const st = Number(err && err.status) || 0;
          const retryable = st === 0 || st === 408 || st === 429 || st >= 500;
          if (!retryable || attempt === 3) break;
          const waitMs = st === 429 ? 15000 * (attempt + 1) : 3000 * Math.pow(2, attempt);
          if (onProgress) {
            onProgress({
              phase: "retry",
              multiPart: false,
              partIndex: 1,
              totalParts: 1,
              attempt: attempt + 1,
              waitSec: Math.round(waitMs / 1000),
              reason: st ? `HTTP ${st}` : "انقطاع"
            });
          }
          await sleep(waitMs, signal);
        }
      }
      if (singleErr) throw singleErr;
      return {
        ...singleRes,
        preformattedSections: singleRes.sections || null,
        partsCount: 1
      };
    }

    // Parallel Multi-Part Upload + Transcription/Formatting (up to 4 concurrent workers!)
    const totalParts = parts.length;
    const results = new Array(totalParts).fill(null);
    const concurrency = Math.min(4, totalParts);
    let completedParts = 0;
    let nextIdx = 0;
    let anyFlashFallback = false;

    async function worker() {
      while (nextIdx < totalParts) {
        const idx = nextIdx++;
        const part = parts[idx];
        let lastErr = null;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            const res = await transcribeSingleAudioBlob(
              part.blob,
              part.mimeType || audioPack.mimeType || "audio/mpeg",
              part.durationSec || null,
              part.offsetSec || 0,
              `mia_lecture_part_${idx + 1}_of_${totalParts}`,
              options,
              (info) => {
                if (onProgress) {
                  onProgress({
                    ...info,
                    multiPart: true,
                    partIndex: idx + 1,
                    totalParts,
                    completedParts
                  });
                }
              },
              signal,
              idx + attempt,
              sessionState
            );
            results[idx] = res;
            if (res.fellBackToFlash) anyFlashFallback = true;
            lastErr = null;
            break;
          } catch (err) {
            if (isAbortError(err, signal)) throw err;
            lastErr = err;
            const st = Number(err && err.status) || 0;
            const retryable = st === 0 || st === 408 || st === 429 || st >= 500;
            if (!retryable || attempt === 3) break;
            const waitMs = st === 429 ? 15000 * (attempt + 1) : 3000 * Math.pow(2, attempt);
            if (onProgress) {
              onProgress({
                phase: "retry",
                multiPart: true,
                partIndex: idx + 1,
                totalParts,
                completedParts,
                attempt: attempt + 1,
                waitSec: Math.round(waitMs / 1000),
                reason: st ? `HTTP ${st}` : "انقطاع"
              });
            }
            await sleep(waitMs, signal);
          }
        }
        if (lastErr) throw lastErr;
        completedParts++;
        if (onProgress) {
          onProgress({
            phase: "part_done",
            multiPart: true,
            partIndex: idx + 1,
            totalParts,
            completedParts
          });
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const combinedTranscript = joinPartsTrimmingOverlap(results.map((r) => (r && r.transcript) || "").filter(Boolean));
    const totalWords = results.reduce((sum, r) => sum + ((r && r.wordCount) || 0), 0);
    const allPreformatted = results.every((r) => r && Array.isArray(r.sections) && r.sections.length > 0);
    const preformattedSections = allPreformatted ? results.flatMap((r) => r.sections) : null;

    return {
      transcript: combinedTranscript,
      preformattedSections,
      wordCount: totalWords,
      hasWordTimestamps: results.some((r) => r && r.hasWordTimestamps),
      usedModel: anyFlashFallback ? FLASH_LITE_MODEL : TRANSCRIBE_MODEL,
      usedTierLabel: googleTiers.map((t) => t.label).join(" + "),
      fellBackToFlash: anyFlashFallback,
      singlePass: allPreformatted,
      partsCount: totalParts
    };
  }

  // ---- Direct Google generateContent (Gemini 3.x, thinkingLevel, clean 400 recovery) ----
  async function callGoogleGenerateContent(apiKey, model, payload, signal) {
    const url = `${GOOGLE_BASE_URL}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    let activePayload = payload;
    let strippedThinking = false;

    for (let retry = 0; retry < 2; retry++) {
      let res;
      try {
        res = await fetch(url, {
          method: "POST",
          signal,
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          body: JSON.stringify(activePayload)
        });
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        if (retry === 0) { await sleep(2000, signal); continue; }
        throw new Error("تعذر الاتصال بسيرفر جوجل (تحقق من الإنترنت).");
      }

      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        const candidate = json?.candidates?.[0];
        const finishReason = candidate?.finishReason;
        const text = candidate?.content?.parts?.filter((p) => !p.thought).map((p) => p.text || "").join("") || "";

        if (finishReason === "MAX_TOKENS") {
          const err = new Error("انقطعت استجابة النموذج قبل اكتمالها (MAX_TOKENS).");
          err.code = "MAX_TOKENS";
          throw err;
        }
        if (!text.trim()) {
          const blockReason = json?.promptFeedback?.blockReason;
          if (blockReason) throw new Error(`رفض النموذج الطلب (${blockReason}).`);
          if (retry === 0) { await sleep(1500, signal); continue; }
          throw new Error("استجابة فارغة من النموذج.");
        }
        const u = json?.usageMetadata || {};
        callGoogleGenerateContent._lastUsage = {
          inputTokens: Number(u.promptTokenCount || 0),
          outputTokens: Number(u.candidatesTokenCount || 0)
        };
        return text.trim();
      }

      const errBody = await res.json().catch(() => ({}));
      const errMsg = errBody?.error?.message || `HTTP ${res.status}`;
      const err = new Error(errMsg);
      err.status = res.status;

      // Clean HTTP 400 recovery: if thinkingConfig was rejected by a model/route,
      // strip thinkingConfig and retry ONCE immediately before failing over!
      if (res.status === 400 && !strippedThinking && activePayload?.generationConfig?.thinkingConfig) {
        strippedThinking = true;
        const nextGenCfg = { ...activePayload.generationConfig };
        delete nextGenCfg.thinkingConfig;
        activePayload = { ...activePayload, generationConfig: nextGenCfg };
        continue;
      }

      if (res.status === 429 || res.status === 503) {
        if (retry === 0) {
          await sleep(retryAfterMs(res, 3000), signal);
          continue;
        }
      }
      throw err;
    }
    throw new Error("فشل الاتصال بـ Gemini API.");
  }

  // ---- OpenRouter Chat Completions (Tier 3 fallback & parallel boost, full Vision support) ----
  async function callOpenRouter(apiKey, orModel, systemText, userParts, maxTokens, expectJson, signal) {
    const content = userParts.map((p) => {
      if (p.inlineData && p.inlineData.data) {
        const mime = p.inlineData.mimeType || "image/jpeg";
        return {
          type: "image_url",
          image_url: { url: `data:${mime};base64,${p.inlineData.data}` }
        };
      }
      return { type: "text", text: p.text || "" };
    });

    const body = {
      model: orModel,
      temperature: 0.2,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: systemText },
        { role: "user", content }
      ]
    };
    if (expectJson) {
      body.response_format = { type: "json_object" };
    }

    for (let retry = 0; retry < 2; retry++) {
      let res;
      try {
        res = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
          method: "POST",
          signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
            "HTTP-Referer": (typeof location !== "undefined" && location.origin) ? location.origin : "https://mia-lecture-fusion.app",
            "X-Title": "MIA Lecture Fusion v5"
          },
          body: JSON.stringify(body)
        });
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        if (retry === 0) { await sleep(2000, signal); continue; }
        throw new Error("تعذر الاتصال بـ OpenRouter.");
      }

      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        const choice = json?.choices?.[0];
        if (choice?.finish_reason === "length") {
          const err = new Error("انقطعت استجابة OpenRouter قبل اكتمالها (MAX_TOKENS).");
          err.code = "MAX_TOKENS";
          throw err;
        }
        const text = typeof choice?.message?.content === "string" ? choice.message.content.trim() : "";
        if (!text) {
          if (retry === 0) { await sleep(1500, signal); continue; }
          throw new Error("استجابة فارغة من OpenRouter.");
        }
        const u = json?.usage || {};
        callOpenRouter._lastUsage = {
          inputTokens: Number(u.prompt_tokens || 0),
          outputTokens: Number(u.completion_tokens || 0)
        };
        return text;
      }

      const errBody = await res.json().catch(() => ({}));
      const errMsg = errBody?.error?.message || `OpenRouter HTTP ${res.status}`;
      const err = new Error(errMsg);
      err.status = res.status;

      if (res.status === 429 || res.status === 503) {
        if (retry === 0) {
          await sleep(retryAfterMs(res, 3000), signal);
          continue;
        }
      }
      throw err;
    }
    throw new Error("فشل الاتصال بـ OpenRouter.");
  }

  /**
   * Smart 3-Tier Generation: routes seamlessly across
   * Tier 1 (Google Free) -> Tier 2 (Google Paid) -> Tier 3 (OpenRouter)
   * with automatic cooldown skipping on 429/503/402.
   */
  async function generateSmartRouted(router, preferSlotOffset, options, signal) {
    const { systemText, userParts, googleModel, openRouterModel, maxOutputTokens, expectJson } = options;
    const ordered = router.getOrderedTiers(true, preferSlotOffset);
    if (!ordered.length) throw new Error("يرجى إدخال مفتاح API واحد على الأقل.");

    let lastError = null;
    for (const tier of ordered) {
      try {
        let text;
        if (tier.provider === "openrouter") {
          text = await callOpenRouter(
            tier.key,
            openRouterModel,
            systemText,
            userParts,
            maxOutputTokens,
            expectJson,
            signal
          );
        } else {
          const payload = {
            systemInstruction: { parts: [{ text: systemText }] },
            contents: [{ role: "user", parts: userParts }],
            generationConfig: {
              temperature: 0.2,
              maxOutputTokens,
              thinkingConfig: { thinkingLevel: googleModel === FLASH_LITE_MODEL ? "minimal" : "low" }
            }
          };
          if (expectJson) {
            payload.generationConfig.responseMimeType = "application/json";
          }
          text = await callGoogleGenerateContent(tier.key, googleModel, payload, signal);
        }
        const lastU = tier.provider === "openrouter" ? callOpenRouter._lastUsage : callGoogleGenerateContent._lastUsage;
        router.recordSuccess(tier, lastU);
        return { text, tier };
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        lastError = err;
        if (err.status === 429 || err.status === 503) {
          router.markCooldown(tier, 45000);
        } else if (err.status === 401 || err.status === 402 || err.status === 403) {
          router.markCooldown(tier, 600000);
        }
      }
    }
    throw lastError || new Error("فشل الاتصال بجميع المفاتيح المفعّلة.");
  }

  // ---- Transcript slicing (v5.0 — powered by exact word-level timestamps!) ----
  const STOP_EN = new Set(["the","and","for","with","this","that","from","are","was","were","will","can","slide","slides","lecture","doctor","patient","patients","treatment","clinical","important","note","notes","type","types","case","cases","also","than","then","when","what","which","there","their","these","those","into","over","under","between","during","after","before","about","because","should","would","could","have","has","had","not","but","all","any","each","per","via","use","used","using"]);
  const STOP_AR = new Set(["في","من","إلى","على","أن","إن","ما","لا","هو","هي","ده","دي","كده","يعني","عشان","لما","لو","مع","عن","بعد","قبل","عند","بين","كل","أي","مش","فيه","فيها","اللي","إيه","ازاي","إزاي","كمان","بس","أو","و","يا","ده","دي","دول","كان","كانت","يكون","تكون","عليه","عليها","فيه","منه","منها","له","لها","به","بها","ذات","نفس","غير","أكثر","أقل","جدا","جداً","اوي","أوي","قوي","خالص","طبعا","طبعاً","مثلا","مثلاً","حاجه","حاجة","موضوع","المحاضرة","الدكتور","السلايد","الامتحان"]);

  function parseTimeTokens(text) {
    const out = [];
    const re = /(\d{1,2}):(\d{2})(?::(\d{2}))?/g;
    let m;
    while ((m = re.exec(String(text || ""))) !== null) {
      out.push(m[3] !== undefined
        ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
        : Number(m[1]) * 60 + Number(m[2]));
    }
    return out;
  }

  function splitLongParagraph(text, maxLen) {
    if (text.length <= maxLen) return [text];
    const pieces = [];
    let current = "";
    for (const sentence of text.split(/(?<=[.!؟?])\s+/)) {
      if (current && current.length + sentence.length + 1 > maxLen) {
        pieces.push(current);
        current = sentence;
      } else {
        current = current ? current + " " + sentence : sentence;
      }
      while (current.length > maxLen) {
        pieces.push(current.slice(0, maxLen));
        current = current.slice(maxLen);
      }
    }
    if (current) pieces.push(current);
    return pieces;
  }

  function parseTranscriptUnits(fullTranscript) {
    const full = String(fullTranscript || "");
    const paragraphs = full.split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean);
    const units = [];
    let totalDuration = 0;
    let offset = 0;
    for (const para of paragraphs) {
      const idx = full.indexOf(para.slice(0, 40), offset);
      const charStart = idx === -1 ? offset : idx;
      offset = charStart + para.length;
      for (const piece of splitLongParagraph(para, 3000)) {
        const explicit = parseTimeTokens(piece.match(/\[[^\]]*\d:\d{2}[^\]]*\]/)?.[0] || "");
        const timeSec = explicit.length ? explicit[0] : null;
        if (timeSec !== null) totalDuration = Math.max(totalDuration, timeSec);
        units.push({ text: piece, charStart, charEnd: charStart + piece.length, timeSec });
      }
    }
    return { units, totalDuration };
  }

  function extractBatchTerms(batchSlides) {
    const freq = new Map();
    const text = (batchSlides || []).map((s) => `${s.title || ""} ${s.raw_text || ""}`).join(" ");
    const add = (term, weight) => {
      const cur = freq.get(term) || { term, weight, count: 0 };
      cur.count++;
      freq.set(term, cur);
    };
    for (const raw of text.match(/[A-Za-z][A-Za-z0-9-]{3,}/g) || []) {
      const term = raw.toLowerCase();
      if (!STOP_EN.has(term)) add(term, Math.min(3 + term.length / 6, 5));
    }
    for (const raw of text.match(/[\u0600-\u06FF]{4,}/g) || []) {
      if (!STOP_AR.has(raw)) add(raw, 1 + raw.length / 8);
    }
    return [...freq.values()]
      .map((t) => ({ term: t.term, score: t.weight * (1 + Math.log(t.count)) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 60);
  }

  function scoreUnitForTerms(unit, terms) {
    const hay = unit.text.toLowerCase();
    let score = 0;
    for (const { term, score: termScore } of terms) {
      let idx = hay.indexOf(term);
      let hits = 0;
      while (idx !== -1 && hits < 3) {
        hits++;
        idx = hay.indexOf(term, idx + term.length);
      }
      score += hits * termScore;
    }
    return score / Math.sqrt(unit.text.length / 500 + 1);
  }

  function sliceTranscriptForBatch(fullTranscript, batchSlides, positionIdx, positionTotal) {
    const full = String(fullTranscript || "");
    if (!full || positionTotal <= 1 || full.length < 10000) return { text: full, fullChars: full.length, sliceChars: full.length };

    const { units, totalDuration } = parseTranscriptUnits(full);
    if (!units.length) return { text: full, fullChars: full.length, sliceChars: full.length };

    const avgTextLen = (batchSlides || []).reduce((sum, s) => sum + (s.raw_text || "").length, 0) / Math.max(1, (batchSlides || []).length);
    const isVisionHeavy = avgTextLen < 80;

    const share = 1 / positionTotal;
    const center = (positionIdx + 0.5) / positionTotal;
    const centerTime = totalDuration ? center * totalDuration : null;
    const halfWidthFrac = isVisionHeavy ? share * 1.6 : share * 1.25;
    const halfWidthSec = totalDuration
      ? Math.max(halfWidthFrac * totalDuration, (share * totalDuration) / 2 + (isVisionHeavy ? 300 : 210))
      : null;

    const fracOf = (u) => ((u.charStart + u.charEnd) / 2) / Math.max(1, full.length);
    let windowUnits = units.filter((u) => {
      if (Math.abs(fracOf(u) - center) <= halfWidthFrac) return true;
      if (centerTime !== null && u.timeSec !== null && Math.abs(u.timeSec - centerTime) <= halfWidthSec) return true;
      return false;
    });
    if (!windowUnits.length) {
      windowUnits = [[...units].sort((a, b) => Math.abs(fracOf(a) - center) - Math.abs(fracOf(b) - center))[0]];
    }

    const windowCapRatio = isVisionHeavy ? 0.48 : 0.40;
    const totalCapRatio = isVisionHeavy ? 0.52 : 0.45;
    const windowCap = Math.floor(full.length * windowCapRatio);
    let windowChars = windowUnits.reduce((sum, u) => sum + u.text.length, 0);
    if (windowChars > windowCap) {
      const byDistance = [...windowUnits].sort((a, b) => Math.abs(fracOf(a) - center) - Math.abs(fracOf(b) - center));
      const kept = [];
      let keptChars = 0;
      for (const u of byDistance) {
        if (kept.length && keptChars + u.text.length > windowCap) continue;
        kept.push(u);
        keptChars += u.text.length;
      }
      windowUnits = kept.sort((a, b) => a.charStart - b.charStart);
      windowChars = keptChars;
    }

    const inWindow = new Set(windowUnits);
    const rescueBudget = Math.min(
      Math.floor(full.length * 0.08),
      Math.floor(full.length * totalCapRatio) - windowChars - 200
    );
    let rescueUnits = [];
    if (rescueBudget > 500) {
      const terms = extractBatchTerms(batchSlides);
      if (terms.length) {
        const scored = units
          .filter((u) => !inWindow.has(u))
          .map((u) => ({ unit: u, score: scoreUnitForTerms(u, terms) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score);
        let used = 0;
        for (const { unit } of scored) {
          if (used + unit.text.length > rescueBudget) continue;
          rescueUnits.push(unit);
          used += unit.text.length;
        }
        rescueUnits.sort((a, b) => a.charStart - b.charStart);
      }
    }

    let text = windowUnits.map((u) => u.text).join("\n\n");
    if (rescueUnits.length) {
      text += "\n\n=== EXTRA MATCHING TRANSCRIPT EXCERPTS (from elsewhere in the lecture, for context) ===\n" +
        rescueUnits.map((u) => u.text).join("\n\n");
    }
    return { text, fullChars: full.length, sliceChars: text.length };
  }

  /**
   * Fuse ONE batch of slides (up to 10 slides) via Smart 3-Tier Router
   */
  async function fuseSlideBatch(batchSlides, batchIdx, totalBatches, lectureName, fullTranscript, router, fusionModel, signal, position) {
    const posIdx = position && Number.isFinite(position.positionIdx) ? position.positionIdx : batchIdx;
    const posTotal = position && Number.isFinite(position.positionTotal) ? position.positionTotal : totalBatches;
    const slice = sliceTranscriptForBatch(fullTranscript, batchSlides, posIdx, posTotal);

    const userParts = [
      {
        text: `LECTURE TITLE: ${lectureName}\nBATCH ${posIdx + 1} OF ${posTotal} (Slides ${batchSlides[0].slide_number} to ${batchSlides[batchSlides.length - 1].slide_number})\n\n=== RELEVANT DOCTOR AUDIO TRANSCRIPT (with accurate word-level timestamps) ===\n${slice.text}\n\n=== SLIDES IN THIS BATCH ===\n`
      }
    ];

    for (const s of batchSlides) {
      if (s.is_vision && s.image_base64) {
        const label = s.vision_reason === "diagram"
          ? "HYBRID SLIDE WITH EMBEDDED DIAGRAM/VISUAL — read BOTH the slide text AND the diagram/image below!"
          : "SCANNED/IMAGE SLIDE — read text & diagrams from the attached image below.";
        userParts.push({
          text: `\n[SLIDE ${s.slide_number}] (${label} Extracted text: ${s.raw_text || "none"})\n`
        });
        userParts.push({
          inlineData: { mimeType: "image/jpeg", data: s.image_base64 }
        });
      } else {
        userParts.push({ text: `\n[SLIDE ${s.slide_number}]\n${s.raw_text}\n` });
      }
    }

    userParts.push({
      text: `\nGenerate valid JSON with the "slides" array for ONLY slides ${batchSlides[0].slide_number} to ${batchSlides[batchSlides.length - 1].slide_number}.`
    });

    const openRouterModel = fusionModel === FLASH_LITE_MODEL ? OPENROUTER_LITE_MODEL : OPENROUTER_FLASH_MODEL;
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // Attempt 0 respects worker slot (starts with Tier 1 Free); retries shift to next tier
        const slotOffset = attempt === 0 ? (batchIdx % Math.max(1, router.tiers.length)) : attempt;
        const { text } = await generateSmartRouted(
          router,
          slotOffset,
          {
            systemText: BATCH_FUSION_SYSTEM,
            userParts,
            googleModel: fusionModel,
            openRouterModel,
            maxOutputTokens: 32768,
            expectJson: true
          },
          signal
        );
        const parsed = parseJsonSafely(text);
        const slides = Array.isArray(parsed.slides) ? parsed.slides : [];
        if (!slides.length) throw new Error("رجعت دفعة الدمج بدون سلايدات.");
        return slides;
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        lastError = err;
        if (attempt < 2) await sleep(1500 * (attempt + 1), signal);
      }
    }
    throw lastError || new Error("فشل دمج دفعة السلايدات.");
  }

  /**
   * Batched Lecture Fusion — runs up to 3 parallel workers across all active tiers!
   */
  async function fuseLectureBatched(slidesData, fullTranscript, options, onProgress, signal) {
    const router = options.router || createTierRouter(options.keyConfig);
    const fusionModel = options.fusionModel || DEFAULT_MODEL;
    const allSlides = slidesData.slides || [];
    const batches = [];
    for (let i = 0; i < allSlides.length; i += SLIDES_PER_BATCH) {
      batches.push(allSlides.slice(i, i + SLIDES_PER_BATCH));
    }

    const batchResults = new Array(batches.length).fill(null);
    const batchErrors = new Array(batches.length).fill(null);
    // 1 key = 1 worker, 2 keys = 2 parallel workers, 3 keys (Free + Paid + OpenRouter) = 3 parallel workers!
    const concurrency = Math.min(3, Math.max(1, router.tiers.length), Math.max(1, batches.length));
    let completed = 0;
    let nextIdx = 0;

    async function worker() {
      while (nextIdx < batches.length) {
        const bIdx = nextIdx++;
        try {
          batchResults[bIdx] = await fuseSlideBatch(
            batches[bIdx],
            bIdx,
            batches.length,
            slidesData.fileName,
            fullTranscript,
            router,
            fusionModel,
            signal,
            { positionIdx: bIdx, positionTotal: batches.length }
          );
        } catch (err) {
          if (isAbortError(err, signal)) throw err;
          batchErrors[bIdx] = err;
        }
        completed++;
        if (onProgress) onProgress(completed, batches.length, router.stats);
      }
    }

    const workers = Array.from({ length: concurrency }, () => worker());
    const settled = await Promise.allSettled(workers);
    const abort = settled.find((r) => r.status === "rejected" && isAbortError(r.reason, signal));
    if (abort) throw abort.reason;

    for (let bIdx = 0; bIdx < batches.length; bIdx++) {
      if (!batchErrors[bIdx]) continue;
      try {
        batchResults[bIdx] = await fuseSlideBatch(
          batches[bIdx],
          bIdx + 1,
          batches.length,
          slidesData.fileName,
          fullTranscript,
          router,
          fusionModel,
          signal,
          { positionIdx: bIdx, positionTotal: batches.length }
        );
        batchErrors[bIdx] = null;
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        batchErrors[bIdx] = err;
      }
    }

    if (batchResults.every((r) => !r)) {
      const firstError = batchErrors.find(Boolean);
      throw firstError || new Error("فشل دمج المحاضرة بالكامل.");
    }

    const byNumber = new Map();
    for (const s of batchResults.flatMap((r) => r || [])) {
      const num = parseInt(s && s.slide_number, 10);
      if (!Number.isFinite(num) || byNumber.has(num)) continue;
      s.slide_number = num;
      byNumber.set(num, s);
    }

    const expected = allSlides.map((s) => s.slide_number);
    let missing = expected.filter((n) => !byNumber.has(n));

    if (missing.length) {
      const missingSlides = allSlides.filter((s) => missing.includes(s.slide_number));
      const missingByBatch = new Map();
      for (const s of missingSlides) {
        const originalIdx = Math.floor(Math.max(0, allSlides.indexOf(s)) / SLIDES_PER_BATCH);
        if (!missingByBatch.has(originalIdx)) missingByBatch.set(originalIdx, []);
        missingByBatch.get(originalIdx).push(s);
      }
      for (const [originalIdx, retryBatch] of missingByBatch) {
        try {
          const retried = await fuseSlideBatch(
            retryBatch,
            originalIdx + 1,
            batches.length,
            slidesData.fileName,
            fullTranscript,
            router,
            fusionModel,
            signal,
            { positionIdx: originalIdx, positionTotal: batches.length }
          );
          for (const s of retried) {
            const num = parseInt(s && s.slide_number, 10);
            if (!Number.isFinite(num) || byNumber.has(num)) continue;
            s.slide_number = num;
            byNumber.set(num, s);
          }
        } catch (err) {
          if (isAbortError(err, signal)) throw err;
          console.warn("Missing-slide retry failed:", err);
        }
      }
      missing = expected.filter((n) => !byNumber.has(n));
    }

    const mergedSlides = anchorSlideTimestampsFromTranscript([...byNumber.values()].sort((a, b) => a.slide_number - b.slide_number), fullTranscript);
    return { slides: mergedSlides, missingSlides: missing, tierStats: { ...router.stats } };
  }

  /**
   * Radar-prioritized MCQ context (120K cap so slides 70–100 are never dropped)
   */
  function buildMcqContext(mergedSlides, maxChars = 120000) {
    const formatSlide = (s) => {
      const flags = (s.radar_flags || []).map((f) => `[${f.badge}] ${f.quote}`).join(" | ");
      return `Slide ${s.slide_number} (${s.title}): ${s.doctor_explanation}${flags ? "\nRADAR: " + flags : ""}`;
    };
    const radarFirst = [];
    const regular = [];
    for (const s of mergedSlides || []) {
      const isRadar = s.emphasis_level === "high" || (s.radar_flags && s.radar_flags.length > 0);
      (isRadar ? radarFirst : regular).push(formatSlide(s));
    }
    const combined = [...radarFirst, ...regular];
    let out = "";
    for (const entry of combined) {
      if (out.length + entry.length + 2 > maxChars) break;
      out += (out ? "\n\n" : "") + entry;
    }
    return out;
  }

  async function generateMcqs(lectureName, mergedSlides, options, signal) {
    const router = options.router || createTierRouter(options.keyConfig);
    const fusionModel = options.fusionModel || DEFAULT_MODEL;
    const openRouterModel = fusionModel === FLASH_LITE_MODEL ? OPENROUTER_LITE_MODEL : OPENROUTER_FLASH_MODEL;
    const compactContext = buildMcqContext(mergedSlides, 120000);

    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { text } = await generateSmartRouted(
          router,
          attempt,
          {
            systemText: MCQ_SYSTEM,
            userParts: [{ text: `LECTURE: ${lectureName}\n\nFUSED CONTENT & RADAR:\n${compactContext}\n\nGenerate the JSON now.` }],
            googleModel: fusionModel,
            openRouterModel,
            maxOutputTokens: 16384,
            expectJson: true
          },
          signal
        );
        return parseJsonSafely(text);
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        lastError = err;
      }
    }
    throw lastError || new Error("فشل توليد بنك الأسئلة.");
  }

  /**
   * Auto-extract up to 400 unique English medical terms & multi-word phrases from an optional PDF
   * to feed into gemini-transcribe-1's custom_vocabulary (dramatically improves bilingual spelling).
   */
  function extractMedicalVocabularyFromSlides(slidesData, maxTerms = 400) {
    if (!slidesData || !Array.isArray(slidesData.slides)) return "";
    const stop = new Set([
      "The","And","For","With","That","This","From","Into","Over","Under","After","Before","Between",
      "Chapter","Section","Table","Figure","Slide","Page","Note","Key","Point","Study","Studies",
      "Results","Conclusions","Author","Year","Patient","Patients","Treatment","Therapy","Clinical",
      "Medical","Effect","Effects","Using","Used","More","Most","Some","Many","Also","However",
      "Although","Because","When","Where","While","Which","Their","There","These","Those","Other"
    ]);
    const freq = new Map();
    for (const s of slidesData.slides) {
      const txt = String(s.raw_text || s.text || "");
      // Match capitalized English medical terms or acronyms (e.g., HVPC, LFUS, Microdeformation, Brachial Plexus)
      const matches = txt.match(/\b(?:[A-Z]{2,8}|[A-Z][a-z]{3,}(?:[-\s][A-Z]?[a-z]{3,}){0,2})\b/g) || [];
      for (const raw of matches) {
        const term = raw.trim().replace(/\s+/g, " ");
        if (term.length < 3 || term.length > 42 || stop.has(term)) continue;
        freq.set(term, (freq.get(term) || 0) + 1);
      }
    }
    return [...freq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxTerms)
      .map(([t]) => t)
      .join(", ");
  }

  /**
   * Split a long verbatim transcript into ~4,800-char segments at paragraph boundaries
   * so 3 parallel workers (Free + Paid + OpenRouter) can format a 2-hour lecture in ~20 seconds.
   */
  function splitTranscriptForVerbatim(fullTranscript, targetChars = 4800) {
    const clean = String(fullTranscript || "").trim();
    if (!clean) return [];
    const paras = clean.split(/\n\s*\n+/);
    const chunks = [];
    let buf = "";
    for (const para of paras) {
      if (buf && buf.length + para.length + 2 > targetChars) {
        chunks.push(buf.trim());
        buf = para;
      } else {
        buf += (buf ? "\n\n" : "") + para;
      }
    }
    if (buf.trim()) chunks.push(buf.trim());
    return chunks;
  }

  /**
   * Format raw verbatim transcript into clean, first-person organized lecture notes
   * (exact style of MIA structured study PDFs) using 3-tier parallel workers.
   */
  async function formatTranscriptVerbatimBatched(fullTranscript, options, onProgress, signal) {
    const router = options.router || createTierRouter(options.keyConfig);
    const fusionModel = options.fusionModel || DEFAULT_MODEL;
    const openRouterModel = fusionModel === FLASH_LITE_MODEL ? OPENROUTER_LITE_MODEL : OPENROUTER_FLASH_MODEL;
    const filterChatter = options.filterChatter !== false;
    const lectureName = options.lectureName || "محاضرة طبية";

    const chunks = splitTranscriptForVerbatim(fullTranscript, 4800);
    if (!chunks.length) {
      throw new Error("التفريغ الصوتي فارغ — لم يتم العثور على كلام للتنسيق.");
    }

    const results = new Array(chunks.length).fill(null);
    const concurrency = Math.min(3, Math.max(1, router.tiers.length), chunks.length);
    let completed = 0;
    let nextIdx = 0;

    const chatterRule = filterChatter
      ? "Skip pure off-topic Zoom/classroom logistics (like 'الشاشة ظاهرة؟', 'افتح المايك', attendance roll call), while keeping 100% of the scientific, clinical, and exam content verbatim in first person."
      : "Keep ALL parts of the lecture including discussions and Q&A verbatim in first person, formatted cleanly.";

    async function formatOneChunk(chunkText, idx) {
      const userPrompt = `LECTURE: ${lectureName} (Part ${idx + 1} of ${chunks.length})
CHATTER POLICY: ${chatterRule}

RAW VERBATIM TRANSCRIPT SEGMENT:
${chunkText}

Organize this exact segment into clean first-person study sections (على لسان المحاضر بدون اختصار ولا صيغة غائب) and return ONLY valid JSON.`;

      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const { text } = await generateSmartRouted(
            router,
            idx + attempt,
            {
              systemText: VERBATIM_FORMAT_SYSTEM,
              userParts: [{ text: userPrompt }],
              googleModel: fusionModel,
              openRouterModel,
              maxOutputTokens: 16384,
              expectJson: true
            },
            signal
          );
          const parsed = parseJsonSafely(text);
          if (parsed && Array.isArray(parsed.sections) && parsed.sections.length) {
            return parsed.sections;
          }
        } catch (err) {
          if (isAbortError(err, signal)) throw err;
          lastErr = err;
        }
      }
      // Graceful fallback: never lose a segment — preserve raw paragraphs cleanly!
      const fallbackParas = chunkText.split(/\n\s*\n+/).map((t) => ({ type: "p", text: t.trim() })).filter((b) => b.text);
      return [{
        title: `الجزء ${idx + 1}`,
        timestamp_sec: 0,
        timestamp_label: "",
        blocks: fallbackParas,
        _fallbackError: lastErr ? lastErr.message : ""
      }];
    }

    async function worker() {
      while (nextIdx < chunks.length) {
        const idx = nextIdx++;
        results[idx] = await formatOneChunk(chunks[idx], idx);
        completed++;
        if (onProgress) onProgress(completed, chunks.length, router.stats);
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const allSections = results.flat().filter(Boolean);
    return {
      mode: "verbatim_notes",
      lectureTitle: lectureName,
      sections: allSections,
      tierStats: { ...router.stats }
    };
  }

  async function generateMcqsFromVerbatim(lectureName, sections, options, signal) {
    const router = options.router || createTierRouter(options.keyConfig);
    const fusionModel = options.fusionModel || DEFAULT_MODEL;
    const openRouterModel = fusionModel === FLASH_LITE_MODEL ? OPENROUTER_LITE_MODEL : OPENROUTER_FLASH_MODEL;

    let compact = "";
    for (const sec of sections || []) {
      const body = (sec.blocks || [])
        .map((b) => b.type === "p" ? b.text : (b.items || []).join(" | "))
        .join("\n");
      const entry = `## ${sec.title || ""}\n${body}`;
      if (compact.length + entry.length + 2 > 110000) break;
      compact += (compact ? "\n\n" : "") + entry;
    }

    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { text } = await generateSmartRouted(
          router,
          attempt,
          {
            systemText: MCQ_SYSTEM,
            userParts: [{ text: `LECTURE: ${lectureName}\n\nORGANIZED LECTURE NOTES:\n${compact}\n\nGenerate the JSON now.` }],
            googleModel: fusionModel,
            openRouterModel,
            maxOutputTokens: 16384,
            expectJson: true
          },
          signal
        );
        return parseJsonSafely(text);
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        lastError = err;
      }
    }
    throw lastError || new Error("فشل توليد بنك الأسئلة.");
  }


  /**
   * Deterministic timestamp anchor fallback using real word_info [MM:SS] units:
   * If any non-skipped slide (after slide 1) came back with timestamp_sec === 0,
   * match its key medical terms directly against the timestamped transcript units.
   */
  function anchorSlideTimestampsFromTranscript(slides, fullTranscript) {
    if (!Array.isArray(slides) || !slides.length || !fullTranscript) return slides;
    const { units } = parseTranscriptUnits(fullTranscript);
    const timedUnits = units.filter((u) => u.timeSec !== null && u.timeSec > 0);
    if (!timedUnits.length) return slides;

    for (let i = 0; i < slides.length; i++) {
      const s = slides[i];
      if (!s || s.skipped) continue;
      const curSec = Number(s.timestamp_sec || 0);
      if (curSec > 0 || i === 0) continue;
      const terms = extractBatchTerms([s]);
      if (!terms.length) continue;
      let bestUnit = null;
      let bestScore = 0;
      for (const u of timedUnits) {
        const sc = scoreUnitForTerms(u, terms);
        if (sc > bestScore) {
          bestScore = sc;
          bestUnit = u;
        }
      }
      if (bestUnit && bestScore > 2) {
        s.timestamp_sec = Math.round(bestUnit.timeSec);
        s.timestamp_label = formatTimestamp(bestUnit.timeSec);
      }
    }
    return slides;
  }

  /**
   * Pre-run cost & token estimator (transparent for students & doctors before clicking Start).
   */
  function estimateRunCost({ durationSec, audioSizeBytes, pdfPages = 0, mode = "verbatim_notes", model = DEFAULT_MODEL, hasFreeKey = false }) {
    const mins = durationSec && durationSec > 0
      ? durationSec / 60
      : Math.max(5, (audioSizeBytes || 0) / (1024 * 1024) * 1.1);
    const estWords = Math.round(mins * 135);
    const estTranscriptTokens = Math.round(estWords * 1.8);
    const estInputTokens = mode === "slide_fusion"
      ? estTranscriptTokens * 2 + pdfPages * 450
      : Math.round(estTranscriptTokens * 1.25);
    const estOutputTokens = Math.round(estTranscriptTokens * 1.15);

    const isLite = model === FLASH_LITE_MODEL;
    // Approximate paid rates per 1M tokens (Flash-Lite ~$0.10 in / $0.40 out; 3.8 Flash ~$0.30 in / $2.50 out)
    const inRate = isLite ? 0.10 : 0.30;
    const outRate = isLite ? 0.40 : 2.50;
    const audioRatePerMin = 0.002;
    const paidEstUsd = (mins * audioRatePerMin) + (estInputTokens / 1e6) * inRate + (estOutputTokens / 1e6) * outRate;

    return {
      estMinutes: Math.round(mins),
      estTokensK: Math.max(1, Math.round((estInputTokens + estOutputTokens) / 1000)),
      paidEstUsd: Number(paidEstUsd.toFixed(3)),
      freeTierCovered: !!hasFreeKey
    };
  }

  function computeActualCostSummary(usage, model = DEFAULT_MODEL) {
    if (!usage) return null;
    const isLite = model === FLASH_LITE_MODEL;
    const inRate = isLite ? 0.10 : 0.30;
    const outRate = isLite ? 0.40 : 2.50;
    const paidIn = (usage.google_paid?.inputTokens || 0) + (usage.openrouter?.inputTokens || 0);
    const paidOut = (usage.google_paid?.outputTokens || 0) + (usage.openrouter?.outputTokens || 0);
    const totalIn = paidIn + (usage.google_free?.inputTokens || 0);
    const totalOut = paidOut + (usage.google_free?.outputTokens || 0);
    const paidUsd = (paidIn / 1e6) * inRate + (paidOut / 1e6) * outRate;
    return {
      totalTokensK: Math.round((totalIn + totalOut) / 1000),
      paidUsd: Number(paidUsd.toFixed(4))
    };
  }

  return {
    DEFAULT_MODEL,
    FLASH_MODEL,
    FLASH_LITE_MODEL,
    TRANSCRIBE_MODEL,
    createTierRouter,
    testProviderKey,
    transcribeLectureAudio,
    fuseLectureBatched,
    generateMcqs,
    generateMcqsFromVerbatim,
    formatTranscriptVerbatimBatched,
    extractMedicalVocabularyFromSlides,
    splitTranscriptForVerbatim,
    sliceTranscriptForBatch,
    parseTranscribeInteractionResponse,
    buildMcqContext,
    anchorSlideTimestampsFromTranscript,
    estimateRunCost,
    computeActualCostSummary,
    getLastTranscribe1Error: () => lastTranscribe1Error
  };
})();
