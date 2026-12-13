/**
 * MIA Lecture Fusion v5.1 — Zero-Crash RAM-Safe Audio Handler
 * Because Gemini Transcribe 1 natively transcribes up to 8 hours in a single
 * Interactions API request (MP3, M4A, WAV, OGG, AAC, FLAC, WebM), we NEVER need
 * to slice long audio or decode long recordings in browser RAM!
 * 1. Short recordings (<= 10 min mobile / <= 12 min desktop AND 3–10 MB):
 *    optional in-browser 16kHz Mono 24kbps MP3 compression for faster mobile upload.
 * 2. Everything else (including 120+ min / 100+ MB files up to 2 GB):
 *    ZERO-RAM direct 8 MB chunked resumable upload to Gemini Files API.
 */
window.AudioCompressor = (() => {
  const TARGET_SAMPLE_RATE = 16000;
  const MP3_KBPS = 24;

  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
  const SAFE_DECODE_LIMIT_BYTES = (isMobile ? 25 : 45) * 1024 * 1024;
  const SAFE_DECODE_MAX_SECONDS = isMobile ? 1800 : 3000;

  function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
    }
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  // Gemini Transcribe 1 documents these audio MIME types: audio/wav, audio/mp3,
  // audio/aiff, audio/aac, audio/ogg, audio/flac, audio/mpeg, audio/m4a, audio/opus,
  // audio/webm, audio/l16. Phones report m4a as audio/x-m4a / audio/mp4 / video/mp4,
  // which is not on that list, so the extension decides first and the declared type
  // is only normalised or used as a last resort.
  const EXT_MIME = {
    mp3: "audio/mp3", mpga: "audio/mp3", mpeg: "audio/mpeg",
    m4a: "audio/m4a", mp4: "audio/m4a",
    wav: "audio/wav", wave: "audio/wav",
    ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/opus",
    aac: "audio/aac", flac: "audio/flac", webm: "audio/webm",
    aiff: "audio/aiff", aif: "audio/aiff", l16: "audio/l16"
  };

  function inferMimeType(file) {
    const name = (file.name || "").toLowerCase();
    const dot = name.lastIndexOf(".");
    const ext = dot === -1 ? "" : name.slice(dot + 1);
    if (EXT_MIME[ext]) return EXT_MIME[ext];
    const declared = String(file.type || "").toLowerCase();
    if (declared === "audio/x-m4a" || declared === "audio/mp4" || declared === "audio/m4a" || declared === "video/mp4") return "audio/m4a";
    if (declared === "audio/x-wav" || declared === "audio/wave") return "audio/wav";
    if (declared === "audio/x-flac") return "audio/flac";
    if (declared === "audio/x-aiff") return "audio/aiff";
    if (declared.indexOf("audio/") === 0 || declared.indexOf("video/") === 0) return declared;
    return "audio/mpeg";
  }

  function abortError() {
    const err = new Error("تم إلغاء العملية.");
    err.name = "AbortError";
    return err;
  }

  function throwIfAborted(signal) {
    if (signal && signal.aborted) throw abortError();
  }

  function getMediaDuration(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const a = new Audio();
      a.preload = "metadata";
      let settled = false;
      const done = (dur) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        URL.revokeObjectURL(url);
        resolve(Number.isFinite(dur) && dur > 0 ? dur : null);
      };
      const timer = setTimeout(() => done(null), 5000);
      a.onloadedmetadata = () => done(a.duration);
      a.onerror = () => done(null);
      a.src = url;
    });
  }

  async function downsampleTo16kMono(audioBuffer, signal) {
    const origRate = audioBuffer.sampleRate;
    const numChannels = audioBuffer.numberOfChannels;
    const ratio = origRate / TARGET_SAMPLE_RATE;
    const outLen = Math.floor(audioBuffer.length / ratio);
    const pcm16 = new Int16Array(outLen);

    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = numChannels > 1 ? audioBuffer.getChannelData(1) : null;

    const YIELD_EVERY = 1000000;
    for (let i = 0; i < outLen; i++) {
      if (i > 0 && i % YIELD_EVERY === 0) {
        throwIfAborted(signal);
        await new Promise((r) => setTimeout(r, 0));
      }
      const srcPos = Math.floor(i * ratio);
      let sample = ch0[srcPos] || 0;
      if (ch1) sample = (sample + (ch1[srcPos] || 0)) * 0.5;
      sample = Math.max(-1, Math.min(1, sample));
      pcm16[i] = sample < 0 ? sample * 0x8000 : sample * 0x7FFF;
    }
    return pcm16;
  }

  async function encodePcmToMp3(pcm16, signal) {
    const encoder = new lamejs.Mp3Encoder(1, TARGET_SAMPLE_RATE, MP3_KBPS);
    const blockSize = 1152;
    const mp3Data = [];
    let blocks = 0;
    for (let i = 0; i < pcm16.length; i += blockSize) {
      if (++blocks % 150 === 0) {
        throwIfAborted(signal);
        await new Promise((r) => setTimeout(r, 0));
      }
      const chunk = pcm16.subarray(i, i + blockSize);
      const mp3buf = encoder.encodeBuffer(chunk);
      if (mp3buf.length > 0) mp3Data.push(new Int8Array(mp3buf));
    }
    const endBuf = encoder.flush();
    if (endBuf.length > 0) mp3Data.push(new Int8Array(endBuf));
    return new Blob(mp3Data, { type: "audio/mpeg" });
  }

  async function prepareAudio(file, onProgress, signal) {
    const originalSize = file.size;
    const mimeType = inferMimeType(file);
    const durationSec = await getMediaDuration(file);
    throwIfAborted(signal);

    // 1. Small files (<= 3 MB): direct upload without decoding.
    if (originalSize <= 3 * 1024 * 1024) {
      if (onProgress) onProgress(100, "الملف خفيف بالفعل — جاهز للرفع المباشر.");
      return { mode: "direct", blob: file, mimeType, originalSize, processedSize: originalSize, durationSec };
    }

    // 2. Long/large recordings: ZERO-RAM 8 MB chunked upload straight to Gemini Transcribe 1 (up to 8 hours!).
    const safeToDecode =
      durationSec !== null &&
      durationSec <= SAFE_DECODE_MAX_SECONDS &&
      originalSize <= SAFE_DECODE_LIMIT_BYTES;

    if (!safeToDecode) {
      if (onProgress) {
        onProgress(100, `جاهز للرفع المقسّم الآمن (${formatBytes(originalSize)}) — بدون سحب رامات.`);
      }
      return { mode: "direct_large", blob: file, mimeType, originalSize, processedSize: originalSize, durationSec };
    }

    // 3. Short recording (3–10 MB): compress to lightweight 16kHz Mono 24kbps MP3 for faster upload.
    if (typeof window.lamejs !== "undefined") {
      try {
        if (onProgress) onProgress(20, `ضغط الصوت الخفيف (${formatBytes(originalSize)})...`);
        const arrayBuffer = await file.arrayBuffer();
        throwIfAborted(signal);
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        const ctx = new AudioCtx();
        let audioBuffer;
        try {
          audioBuffer = await ctx.decodeAudioData(arrayBuffer);
        } finally {
          if (ctx.close) ctx.close().catch(() => {});
        }
        throwIfAborted(signal);

        if (onProgress) onProgress(55, "تحويل الصوت إلى 16kHz Mono 24kbps MP3...");
        const pcm16 = await downsampleTo16kMono(audioBuffer, signal);
        const mp3Blob = await encodePcmToMp3(pcm16, signal);

        if (onProgress) {
          onProgress(100, `تم الضغط بنجاح: ${formatBytes(originalSize)} → ${formatBytes(mp3Blob.size)}`);
        }
        return {
          mode: "compressed",
          blob: mp3Blob,
          mimeType: "audio/mpeg",
          originalSize,
          processedSize: mp3Blob.size,
          durationSec: audioBuffer.duration
        };
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
        console.warn("Compression skipped, falling back to direct upload:", err);
      }
    }

    if (onProgress) onProgress(100, "جاهز للرفع المباشر عبر Gemini Files API.");
    return { mode: "direct", blob: file, mimeType, originalSize, processedSize: originalSize, durationSec };
  }

  return {
    prepareAudio,
    formatBytes,
    formatTime,
    getMediaDuration,
    SAFE_DECODE_LIMIT_BYTES,
    SAFE_DECODE_MAX_SECONDS
  };
})();
