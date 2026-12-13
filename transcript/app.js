/**
 * Transcript only — upload a lecture audio file, get the full text back.
 * Gemini Transcribe 1 via the Interactions API (v1beta) + Files API resumable upload.
 * No slides, no fusion, no MCQs.
 */
window.TranscriptApp = (() => {
  const BASE = "https://generativelanguage.googleapis.com";
  const MODEL = "gemini-transcribe-1";
  const API_REVISION = "2026-05-20";
  const CHUNK = 8 * 1024 * 1024;          // 8 MB, a multiple Google accepts
  const MAX_RETRIES = 6;                  // per chunk, before we give up loudly
  const UPLOAD_TIMEOUT_MS = 20 * 60 * 1000;
  const STALL_TIMEOUT_MS = 90 * 1000;     // no byte moved for this long = abort
  const REQUEST_TIMEOUT_MS = 120 * 1000;  // any single HTTP call
  const READY_TIMEOUT_MS = 6 * 60 * 1000; // Files API processing
  const POLL_TIMEOUT_MS = 25 * 60 * 1000; // transcription job

  const EXT_MIME = {
    mp3: "audio/mp3", mpga: "audio/mp3", mpeg: "audio/mpeg",
    m4a: "audio/m4a", mp4: "audio/m4a",
    wav: "audio/wav", wave: "audio/wav",
    ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/opus",
    aac: "audio/aac", flac: "audio/flac", webm: "audio/webm",
    aiff: "audio/aiff", aif: "audio/aiff"
  };

  function mimeFor(file) {
    const name = String((file && file.name) || "").toLowerCase();
    const dot = name.lastIndexOf(".");
    const ext = dot === -1 ? "" : name.slice(dot + 1);
    if (EXT_MIME[ext]) return EXT_MIME[ext];
    const declared = String((file && file.type) || "").toLowerCase();
    if (declared === "audio/x-m4a" || declared === "audio/mp4" || declared === "video/mp4") return "audio/m4a";
    if (declared === "audio/x-wav" || declared === "audio/wave") return "audio/wav";
    if (declared === "audio/x-flac") return "audio/flac";
    if (declared === "audio/x-aiff") return "audio/aiff";
    if (declared.indexOf("audio/") === 0 || declared.indexOf("video/") === 0) return declared;
    return "audio/mpeg";
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(t);
        reject(abortError());
      }
      if (signal) {
        if (signal.aborted) { clearTimeout(t); reject(abortError()); return; }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  function abortError() {
    const e = new Error("تم إلغاء العملية.");
    e.name = "AbortError";
    return e;
  }

  // Any single request gets a hard cap so nothing can hang forever.
  async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const outer = options && options.signal;
    const onOuterAbort = () => controller.abort();
    if (outer) {
      if (outer.aborted) throw abortError();
      outer.addEventListener("abort", onOuterAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs || REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
    } catch (err) {
      if (outer && outer.aborted) throw abortError();
      if (err && err.name === "AbortError") {
        throw new Error("انتهت مهلة الاتصال بالسيرفر. جرّب تاني.");
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (outer) outer.removeEventListener("abort", onOuterAbort);
    }
  }

  async function errorText(res) {
    let detail = "";
    try {
      const body = await res.text();
      try {
        const j = JSON.parse(body);
        detail = (j && j.error && j.error.message) || body;
      } catch (_) {
        detail = body;
      }
    } catch (_) {}
    return `HTTP ${res.status}${detail ? ": " + String(detail).slice(0, 400) : ""}`;
  }

  /** Ask Google how many bytes it actually has. Returns null when it can't be read. */
  async function queryOffset(uploadUrl, signal) {
    try {
      const res = await fetchWithTimeout(uploadUrl, {
        method: "POST",
        headers: { "X-Goog-Upload-Command": "query", "Content-Length": "0" },
        signal
      }, 30000);
      const received = res.headers.get("X-Goog-Upload-Size-Received");
      if (res.status === 200) {
        let json = null;
        try { json = await res.json(); } catch (_) {}
        return { size: Number(received) || 0, finalized: true, json };
      }
      if (received !== null) return { size: Number(received), finalized: false, json: null };
      return null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Resumable upload that never restarts from zero: after any failure it asks the
   * server for the committed offset and continues from there.
   */
  async function uploadFile(file, apiKey, hooks, signal) {
    const mime = mimeFor(file);
    const init = await fetchWithTimeout(`${BASE}/upload/v1beta/files`, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(file.size),
        "X-Goog-Upload-Header-Content-Type": mime,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ file: { display_name: "lecture_audio" } }),
      signal
    });
    if (!init.ok) throw new Error("بدء الرفع فشل — " + (await errorText(init)));
    const uploadUrl = init.headers.get("X-Goog-Upload-URL");
    if (!uploadUrl) throw new Error("جوجل مرجعتش رابط رفع. جرّب تاني.");

    const startedAt = Date.now();
    let offset = 0;
    let retries = 0;
    let lastProgressAt = Date.now();
    let lastSize = 0;

    hooks.onProgress(0, file.size, retries);

    while (offset < file.size) {
      if (Date.now() - startedAt > UPLOAD_TIMEOUT_MS) {
        throw new Error("الرفع وقف أكتر من 20 دقيقة. اتصالك بطيء أو النت فصل — جرّب تاني على واي فاي.");
      }
      if (Date.now() - lastProgressAt > STALL_TIMEOUT_MS) {
        throw new Error(`الرفع واقف من غير أي تقدم عند ${Math.round(offset / 1048576)} ميجا. اتأكد من النت وجرّب تاني.`);
      }

      const end = Math.min(file.size, offset + CHUNK);
      const isLast = end >= file.size;
      const slice = file.slice(offset, end);

      let res = null;
      let netError = null;
      try {
        res = await fetchWithTimeout(uploadUrl, {
          method: "POST",
          headers: {
            "X-Goog-Upload-Offset": String(offset),
            "X-Goog-Upload-Command": isLast ? "upload, finalize" : "upload"
          },
          body: slice,
          signal
        }, REQUEST_TIMEOUT_MS);
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
        netError = err;
      }

      if (res && res.ok) {
        offset = end;
        retries = 0;
        lastProgressAt = Date.now();
        hooks.onProgress(offset, file.size, 0);
        if (isLast) {
          let data = null;
          try { data = await res.json(); } catch (_) {}
          if (!data) throw new Error("خلص الرفع بس جوجل مرجعتش بيانات الملف.");
          return { file: data.file || data, mime };
        }
        continue;
      }

      // Anything else: ask where the server actually stopped, then resume there.
      const q = await queryOffset(uploadUrl, signal);
      if (q && q.finalized) {
        const f = (q.json && (q.json.file || q.json)) || null;
        if (f && f.uri) return { file: f, mime };
      }
      if (q && Number.isFinite(q.size) && q.size > offset) {
        offset = q.size;
        lastProgressAt = Date.now();
        hooks.onProgress(offset, file.size, retries);
      }

      retries++;
      if (res && (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404)) {
        throw new Error("الرفع اترفض — " + (await errorText(res)));
      }
      if (retries > MAX_RETRIES) {
        const why = netError ? netError.message : res ? await errorText(res) : "الشبكة قطعت";
        throw new Error(`الرفع فشل بعد ${MAX_RETRIES} محاولات عند ${Math.round(offset / 1048576)} ميجا. آخر خطأ: ${why}`);
      }
      hooks.onRetry(retries, MAX_RETRIES, Math.round(offset / 1048576));
      await sleep(Math.min(1500 * retries, 8000), signal);
    }
    throw new Error("الرفع خلص من غير ما يرجع ملف. جرّب تاني.");
  }

  async function waitUntilActive(fileName, apiKey, hooks, signal) {
    const startedAt = Date.now();
    let state = "PROCESSING";
    while (state !== "ACTIVE") {
      if (Date.now() - startedAt > READY_TIMEOUT_MS) {
        throw new Error("جوجل أخدت أكتر من 6 دقايق تجهّز الملف. جرّب ملف أصغر أو أعد المحاولة.");
      }
      await sleep(3000, signal);
      const res = await fetchWithTimeout(`${BASE}/v1beta/${fileName}`, { headers: { "x-goog-api-key": apiKey }, signal }, 30000);
      if (res.status === 404) throw new Error("الملف اختفى من سيرفر جوجل أثناء التجهيز. ارفعه تاني.");
      if (!res.ok) throw new Error("متابعة حالة الملف فشلت — " + (await errorText(res)));
      const body = await res.json();
      state = body.state || "PROCESSING";
      if (state === "FAILED") throw new Error("جوجل رفضت الملف الصوتي. جرّب صيغة تانية (mp3 أو m4a).");
      hooks.onStage("جاري تجهيز الملف على سيرفر جوجل...");
    }
  }

  function extractText(interaction) {
    const parts = [];
    const steps = Array.isArray(interaction && interaction.steps) ? interaction.steps : [];
    for (const step of steps) {
      const content = Array.isArray(step && step.content) ? step.content : [];
      for (const item of content) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "word_info") continue;
        if (typeof item.text === "string" && item.text.trim()) parts.push(item.text.trim());
      }
    }
    if (!parts.length && typeof (interaction && interaction.output_text) === "string") {
      parts.push(interaction.output_text.trim());
    }
    return parts.join("\n\n").trim();
  }

  async function transcribe(file, apiKey, hooks, signal) {
    hooks.onStage("جاري الرفع...");
    const uploaded = await uploadFile(file, apiKey, hooks, signal);

    hooks.onStage("جاري تجهيز الملف على سيرفر جوجل...");
    await waitUntilActive(uploaded.file.name, apiKey, hooks, signal);

    hooks.onStage("جاري تفريغ المحاضرة...");
    const body = {
      model: MODEL,
      input: [{ type: "audio", uri: uploaded.file.uri, mime_type: uploaded.mime || uploaded.file.mimeType }],
      generation_config: { transcription_config: { language_codes: [] } },
      background: true
    };

    const create = await fetchWithTimeout(`${BASE}/v1beta/interactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
        "Api-Revision": API_REVISION
      },
      body: JSON.stringify(body),
      signal
    }, 60000);
    if (!create.ok) throw new Error("طلب التفريغ فشل — " + (await errorText(create)));

    let interaction = await create.json();
    const id = interaction && interaction.id;
    const startedAt = Date.now();
    const TERMINAL = ["completed", "failed", "cancelled", "canceled"];
    let polls = 0;

    while (id && interaction && interaction.status && TERMINAL.indexOf(interaction.status) === -1) {
      if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
        throw new Error("التفريغ أخد أكتر من 25 دقيقة وما خلصش. جرّب تاني أو قسّم الملف.");
      }
      await sleep(5000, signal);
      polls++;
      hooks.onStage(`جاري التفريغ... (${Math.floor((Date.now() - startedAt) / 1000)} ثانية)`);
      const poll = await fetchWithTimeout(`${BASE}/v1beta/interactions/${encodeURIComponent(id)}`, {
        headers: { "x-goog-api-key": apiKey, "Api-Revision": API_REVISION },
        signal
      }, 60000);
      if (!poll.ok) {
        if (poll.status === 404 || poll.status === 401 || poll.status === 403) {
          throw new Error("متابعة التفريغ فشلت — " + (await errorText(poll)));
        }
        continue;
      }
      interaction = await poll.json();
    }

    if (interaction && interaction.status && interaction.status !== "completed") {
      const detail = interaction.errors ? JSON.stringify(interaction.errors).slice(0, 300) : interaction.status;
      throw new Error(`التفريغ فشل (${detail}).`);
    }

    const text = extractText(interaction);
    if (!text) throw new Error("رجع التفريغ فاضي. اتأكد إن الملف فيه كلام.");
    return { text, file: uploaded.file, interactionId: id };
  }

  async function deleteFile(fileName, apiKey) {
    if (!fileName) return;
    try {
      await fetchWithTimeout(`${BASE}/v1beta/${fileName}`, { method: "DELETE", headers: { "x-goog-api-key": apiKey } }, 20000);
    } catch (_) {}
  }

  return { mimeFor, uploadFile, waitUntilActive, transcribe, extractText, deleteFile, queryOffset, CHUNK };
})();
