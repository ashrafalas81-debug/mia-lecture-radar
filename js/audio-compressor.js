/**
 * MIA Lecture Fusion v5.2 — Zero-RAM Audio Splitter + Smart Compressor
 * 1. Large MP3 / WAV files (> 20 MB, e.g. 109 MB 2-hour lecture):
 *    INSTANT Zero-RAM Splitter (`file.slice` + verified MPEG frame-sync snapping / WAV header rebuild)
 *    cuts into ~16 MB parts (e.g. 7 parts for 110 MB) with ~3s overlap so upload & Gemini Transcribe 1
 *    run IN PARALLEL across Google Free + Paid keys (3–4x faster & stall-proof on mobile!).
 * 2. Medium recordings (3–20 MB within safe RAM limits):
 *    optional in-browser 16kHz Mono 24kbps MP3 compression (shrinks 4–6x before upload).
 * 3. Other large container formats (M4A/OGG/WebM > 20 MB):
 *    ZERO-RAM direct 8 MiB chunked resumable upload (exact Google Files API granularity).
 */
window.AudioCompressor = (() => {
  const TARGET_SAMPLE_RATE = 16000;
  const MP3_KBPS = 24;

  const isMobile = /Android|iPhone|iPad|iPod/i.test((typeof navigator !== "undefined" && navigator.userAgent) || "");
  const COMPRESS_THRESHOLD_BYTES = 3 * 1024 * 1024;
  const SPLIT_THRESHOLD_BYTES = 20 * 1024 * 1024;
  const TARGET_PART_BYTES = 16 * 1024 * 1024; // ~16 MB/part => ~110 MB splits into 7 parts!
  const SAFE_DECODE_LIMIT_BYTES = (isMobile ? 20 : 35) * 1024 * 1024;
  const SAFE_DECODE_MAX_SECONDS = isMobile ? 1500 : 2400;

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
      if (typeof Audio === "undefined" || typeof URL === "undefined") {
        resolve(null);
        return;
      }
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

  // ---- Zero-RAM MPEG Frame Header Parser (for exact MP3 splitting without decoding) ----
  const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const MPEG1_RATES = [44100, 48000, 32000, 0];
  const MPEG2_RATES = [22050, 24000, 16000, 0];
  const MPEG25_RATES = [11025, 12000, 8000, 0];

  function parseMp3FrameLength(bytes, pos) {
    if (pos + 4 > bytes.length) return 0;
    if (bytes[pos] !== 0xFF || (bytes[pos + 1] & 0xE0) !== 0xE0) return 0;
    const versionBits = (bytes[pos + 1] >> 3) & 0x03; // 0=2.5, 1=reserved, 2=2, 3=1
    const layerBits = (bytes[pos + 1] >> 1) & 0x03;   // 1=Layer III
    if (versionBits === 1 || layerBits === 0) return 0;
    const brIdx = (bytes[pos + 2] >> 4) & 0x0F;
    const srIdx = (bytes[pos + 2] >> 2) & 0x03;
    const pad = (bytes[pos + 2] >> 1) & 0x01;
    if (brIdx === 0 || brIdx === 15 || srIdx === 3) return 0;

    const sampleRate = versionBits === 3 ? MPEG1_RATES[srIdx] : (versionBits === 2 ? MPEG2_RATES[srIdx] : MPEG25_RATES[srIdx]);
    if (!sampleRate) return 0;
    const kbps = versionBits === 3 ? MPEG1_L3_BITRATES[brIdx] : MPEG2_L3_BITRATES[brIdx];
    if (!kbps) return 0;

    const coef = (versionBits === 3 && layerBits === 1) ? 144000 : 72000;
    const frameLen = Math.floor((coef * kbps) / sampleRate) + pad;
    return frameLen >= 24 && frameLen <= 2880 ? frameLen : 0;
  }

  async function readSliceBytes(blob, start, length) {
    const end = Math.min(blob.size, start + length);
    const buf = await blob.slice(start, end).arrayBuffer();
    return new Uint8Array(buf);
  }

  async function findMp3AudioStart(file) {
    const head = await readSliceBytes(file, 0, Math.min(file.size, 65536));
    let offset = 0;
    // Skip ID3v2 header if present
    if (head.length >= 10 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
      const tagSize = ((head[6] & 0x7F) << 21) | ((head[7] & 0x7F) << 14) | ((head[8] & 0x7F) << 7) | (head[9] & 0x7F);
      offset = 10 + tagSize;
    }
    const scan = offset < head.length - 4096 ? head.subarray(offset) : await readSliceBytes(file, offset, 16384);
    for (let i = 0; i < scan.length - 4; i++) {
      const len = parseMp3FrameLength(scan, i);
      if (len > 0 && i + len + 4 <= scan.length && parseMp3FrameLength(scan, i + len) > 0) {
        // Check if this first frame is a Xing / Info / VBRI metadata frame; if so, skip it so split parts don't inherit 2h duration!
        const frameText = String.fromCharCode(...scan.subarray(i, Math.min(scan.length, i + Math.min(len, 64))));
        if (frameText.includes("Xing") || frameText.includes("Info") || frameText.includes("VBRI")) {
          return offset + i + len;
        }
        return offset + i;
      }
    }
    return offset;
  }

  async function snapToMp3Frame(file, targetOffset) {
    const winStart = Math.max(0, Math.min(file.size - 16, Math.floor(targetOffset)));
    const buf = await readSliceBytes(file, winStart, 16384);
    for (let i = 0; i < buf.length - 4; i++) {
      const len = parseMp3FrameLength(buf, i);
      if (len > 0 && i + len + 4 <= buf.length && parseMp3FrameLength(buf, i + len) > 0) {
        return winStart + i;
      }
    }
    return winStart;
  }

  /**
   * Zero-RAM MP3 Splitter: cuts a large MP3 into ~16 MB frame-aligned parts with ~3s overlap.
   */
  async function splitMp3ZeroRam(file, durationSec, targetPartBytes = TARGET_PART_BYTES) {
    const audioStart = await findMp3AudioStart(file);
    const audioBytes = file.size - audioStart;
    if (audioBytes <= targetPartBytes * 1.15) return null;

    const numParts = Math.max(2, Math.round(audioBytes / targetPartBytes));
    const stepBytes = Math.floor(audioBytes / numParts);
    const bytesPerSec = durationSec && durationSec > 0 ? audioBytes / durationSec : 16000;
    const overlapBytes = Math.min(Math.floor(bytesPerSec * 3), 96 * 1024); // ~3s overlap so no word is ever clipped

    const boundaries = [audioStart];
    for (let i = 1; i < numParts; i++) {
      const snapped = await snapToMp3Frame(file, audioStart + i * stepBytes);
      boundaries.push(snapped);
    }
    boundaries.push(file.size);

    const parts = [];
    for (let i = 0; i < numParts; i++) {
      let start = boundaries[i];
      if (i > 0 && overlapBytes > 0) {
        start = await snapToMp3Frame(file, Math.max(audioStart, boundaries[i] - overlapBytes));
      }
      const end = boundaries[i + 1];
      if (end <= start) continue;
      const partBlob = file.slice(start, end, "audio/mpeg");
      const offsetSec = durationSec && durationSec > 0
        ? Math.max(0, ((start - audioStart) / audioBytes) * durationSec)
        : 0;
      const partDurSec = durationSec && durationSec > 0
        ? Math.max(1, ((end - start) / audioBytes) * durationSec)
        : null;
      parts.push({
        index: parts.length,
        total: numParts,
        blob: partBlob,
        mimeType: "audio/mpeg",
        size: partBlob.size,
        offsetSec,
        durationSec: partDurSec
      });
    }
    parts.forEach((p, idx) => { p.index = idx; p.total = parts.length; });
    return parts.length > 1 ? parts : null;
  }

  function buildWavHeader(dataLen, numChannels, sampleRate, bitsPerSample) {
    const buf = new ArrayBuffer(44);
    const v = new DataView(buf);
    const writeStr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    const blockAlign = (numChannels * bitsPerSample) / 8;
    const byteRate = sampleRate * blockAlign;
    writeStr(0, "RIFF");
    v.setUint32(4, 36 + dataLen, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); // PCM
    v.setUint16(22, numChannels, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, byteRate, true);
    v.setUint16(32, blockAlign, true);
    v.setUint16(34, bitsPerSample, true);
    writeStr(36, "data");
    v.setUint32(40, dataLen, true);
    return buf;
  }

  async function splitWavZeroRam(file, durationSec, targetPartBytes = TARGET_PART_BYTES) {
    const head = await readSliceBytes(file, 0, Math.min(file.size, 4096));
    if (head.length < 44) return null;
    const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const str = (o, l) => String.fromCharCode(...head.subarray(o, o + l));
    if (str(0, 4) !== "RIFF" || str(8, 4) !== "WAVE") return null;

    let pos = 12;
    let audioFormat = 0, numChannels = 0, sampleRate = 0, bitsPerSample = 0, blockAlign = 2;
    let dataStart = -1, dataLen = 0;
    while (pos + 8 <= head.length) {
      const id = str(pos, 4);
      const size = v.getUint32(pos + 4, true);
      if (id === "fmt " && pos + 24 <= head.length) {
        audioFormat = v.getUint16(pos + 8, true);
        numChannels = v.getUint16(pos + 10, true);
        sampleRate = v.getUint32(pos + 12, true);
        blockAlign = v.getUint16(pos + 20, true) || 2;
        bitsPerSample = v.getUint16(pos + 22, true);
      } else if (id === "data") {
        dataStart = pos + 8;
        dataLen = Math.min(size, file.size - dataStart);
        break;
      }
      pos += 8 + size + (size % 2);
    }
    if (audioFormat !== 1 || dataStart < 0 || dataLen <= targetPartBytes * 1.15) return null;

    const numParts = Math.max(2, Math.round(dataLen / targetPartBytes));
    const stepBytes = Math.floor(dataLen / numParts / blockAlign) * blockAlign;
    const byteRate = sampleRate * blockAlign;
    const overlapBytes = Math.floor((byteRate * 3) / blockAlign) * blockAlign;
    const totalDur = durationSec || (byteRate > 0 ? dataLen / byteRate : null);

    const parts = [];
    for (let i = 0; i < numParts; i++) {
      let start = dataStart + i * stepBytes;
      if (i > 0) start = Math.max(dataStart, start - overlapBytes);
      const end = i === numParts - 1 ? dataStart + dataLen : dataStart + (i + 1) * stepBytes;
      const chunkLen = end - start;
      if (chunkLen <= 0) continue;
      const hdr = buildWavHeader(chunkLen, numChannels, sampleRate, bitsPerSample);
      const partBlob = new Blob([hdr, file.slice(start, end)], { type: "audio/wav" });
      parts.push({
        index: parts.length,
        total: numParts,
        blob: partBlob,
        mimeType: "audio/wav",
        size: partBlob.size,
        offsetSec: totalDur ? Math.max(0, ((start - dataStart) / dataLen) * totalDur) : 0,
        durationSec: totalDur ? Math.max(1, (chunkLen / dataLen) * totalDur) : null
      });
    }
    parts.forEach((p, idx) => { p.index = idx; p.total = parts.length; });
    return parts.length > 1 ? parts : null;
  }

  function canZeroRamSplit(file, mimeType) {
    const m = (mimeType || inferMimeType(file) || "").toLowerCase();
    const n = (file.name || "").toLowerCase();
    return m.includes("mpeg") || m.includes("mp3") || n.endsWith(".mp3") || m.includes("wav") || n.endsWith(".wav");
  }

  async function splitAudioZeroRam(file, durationSec, targetPartBytes = TARGET_PART_BYTES) {
    const mime = inferMimeType(file).toLowerCase();
    const name = (file.name || "").toLowerCase();
    if (mime.includes("mpeg") || mime.includes("mp3") || name.endsWith(".mp3")) {
      return await splitMp3ZeroRam(file, durationSec, targetPartBytes);
    }
    if (mime.includes("wav") || name.endsWith(".wav")) {
      return await splitWavZeroRam(file, durationSec, targetPartBytes);
    }
    return null;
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

  async function prepareAudio(file, onProgress, signal, opts) {
    const enableSplit = !opts || opts.enableSplit !== false;
    const originalSize = file.size;
    const mimeType = inferMimeType(file);
    const durationSec = await getMediaDuration(file);
    throwIfAborted(signal);

    // 1. Small files (<= 3 MB): direct upload without decoding.
    if (originalSize <= COMPRESS_THRESHOLD_BYTES) {
      if (onProgress) onProgress(100, "الملف خفيف بالفعل — جاهز للرفع المباشر.");
      return { mode: "direct", blob: file, mimeType, originalSize, processedSize: originalSize, durationSec, parts: null };
    }

    // 2. Large MP3/WAV files (> 20 MB): INSTANT Zero-RAM Splitter (~16 MB/part => ~7 parts for 110 MB!)
    if (enableSplit && originalSize > SPLIT_THRESHOLD_BYTES && canZeroRamSplit(file, mimeType)) {
      if (onProgress) onProgress(40, `✂️ قص وتقسيم الملف (${formatBytes(originalSize)}) تلقائياً بدون سحب رامات...`);
      try {
        const parts = await splitAudioZeroRam(file, durationSec, TARGET_PART_BYTES);
        throwIfAborted(signal);
        if (parts && parts.length > 1) {
          const avgSize = formatBytes(Math.round(originalSize / parts.length));
          if (onProgress) {
            onProgress(100, `✂️ تم قص الصوت إلى ${parts.length} أجزاء (~${avgSize}/جزء) للرفع والتفريغ بالتوازي!`);
          }
          return {
            mode: "split_parallel",
            blob: file,
            mimeType: parts[0].mimeType,
            originalSize,
            processedSize: originalSize,
            durationSec,
            parts
          };
        }
      } catch (splitErr) {
        if (splitErr && splitErr.name === "AbortError") throw splitErr;
        console.warn("Zero-RAM split skipped, falling back to single 8 MiB chunked upload:", splitErr);
      }
    }

    // 3. Other large files (e.g. M4A/OGG/WebM > 20 MB): ZERO-RAM direct 8 MiB chunked upload.
    const safeToDecode =
      durationSec !== null &&
      durationSec <= SAFE_DECODE_MAX_SECONDS &&
      originalSize <= SAFE_DECODE_LIMIT_BYTES;

    if (!safeToDecode) {
      if (onProgress) {
        onProgress(100, `جاهز للرفع المقسّم الآمن 8 MB (${formatBytes(originalSize)}) — بدون سحب رامات.`);
      }
      return { mode: "direct_large", blob: file, mimeType, originalSize, processedSize: originalSize, durationSec, parts: null };
    }

    // 4. Medium recordings (3–20 MB): compress to lightweight 16kHz Mono 24kbps MP3 (4–6x smaller).
    if (typeof window !== "undefined" && typeof window.lamejs !== "undefined") {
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
          durationSec: audioBuffer.duration,
          parts: null
        };
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
        console.warn("Compression skipped, falling back to direct upload:", err);
      }
    }

    if (onProgress) onProgress(100, "جاهز للرفع المباشر عبر Gemini Files API.");
    return { mode: "direct", blob: file, mimeType, originalSize, processedSize: originalSize, durationSec, parts: null };
  }

  return {
    prepareAudio,
    splitAudioZeroRam,
    canZeroRamSplit,
    formatBytes,
    formatTime,
    getMediaDuration,
    COMPRESS_THRESHOLD_BYTES,
    SPLIT_THRESHOLD_BYTES,
    TARGET_PART_BYTES,
    SAFE_DECODE_LIMIT_BYTES,
    SAFE_DECODE_MAX_SECONDS
  };
})();
