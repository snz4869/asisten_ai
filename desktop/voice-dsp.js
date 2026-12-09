(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.MikuVoiceDSP = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /**
   * Trim excessive leading/trailing dead silence while preserving soft natural attacks/tails.
   */
  function trimSilence(input, sampleRate, { threshold = 0.004, padStartSec = 0.025, padEndSec = 0.04 } = {}) {
    if (!input || input.length === 0) return new Float32Array(0);
    const len = input.length;
    let first = 0;
    while (first < len && Math.abs(input[first]) < threshold) first++;
    if (first >= len) return new Float32Array(input);

    let last = len - 1;
    while (last > first && Math.abs(input[last]) < threshold) last--;

    const padStart = Math.round(sampleRate * padStartSec);
    const padEnd = Math.round(sampleRate * padEndSec);
    const start = Math.max(0, first - padStart);
    const end = Math.min(len, last + 1 + padEnd);
    return input.subarray(start, end);
  }

  /**
   * Apply smooth cosine fade-in and fade-out to eliminate clicks at chunk boundaries.
   */
  function applyEdgeFades(buf, sampleRate, fadeInSec = 0.01, fadeOutSec = 0.024) {
    const len = buf.length;
    if (len < 8) return buf;
    const fadeIn = Math.min(Math.round(sampleRate * fadeInSec), Math.floor(len * 0.25));
    const fadeOut = Math.min(Math.round(sampleRate * fadeOutSec), Math.floor(len * 0.35));
    for (let i = 0; i < fadeIn; i++) {
      const g = 0.5 * (1 - Math.cos((Math.PI * i) / fadeIn));
      buf[i] *= g;
    }
    for (let i = 0; i < fadeOut; i++) {
      const g = 0.5 * (1 - Math.cos((Math.PI * i) / fadeOut));
      buf[len - 1 - i] *= g;
    }
    return buf;
  }

  /**
   * Compute RMS energy and zero-crossing rate (Hz) of a slice [start, start + len).
   */
  function analyzeFrame(input, start, len, sampleRate) {
    let sumSq = 0;
    let zc = 0;
    let prev = input[start];
    for (let i = 0; i < len; i++) {
      const v = input[start + i];
      sumSq += v * v;
      if ((v >= 0 && prev < 0) || (v < 0 && prev >= 0)) zc++;
      prev = v;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, len));
    const zcHz = (zc * 0.5 * sampleRate) / Math.max(1, len);
    return { rms, zcHz };
  }

  /**
   * Find the best pitch-period lag T0 in [minLag, maxLag] for a steady voiced frame,
   * comparing input[anchor .. anchor + cmpLen) against input[anchor + dir*lag .. + cmpLen).
   * dir = -1 (step back to stretch) or +1 (step forward to shorten).
   */
  function findPitchLag(input, anchor, cmpLen, minLag, maxLag, dir, stride) {
    let tplEnergy = 0;
    for (let j = 0; j < cmpLen; j += stride) {
      const v = input[anchor + j];
      tplEnergy += v * v;
    }
    if (tplEnergy < 1e-7) return { lag: 0, corr: 0 };

    // Stage 1: coarse scan
    const coarseStep = stride >= 2 ? 4 : 2;
    let coarseLag = minLag;
    let coarseCorr = -Infinity;
    for (let lag = minLag; lag <= maxLag; lag += coarseStep) {
      const cand = anchor + dir * lag;
      let dot = 0;
      let candEnergy = 0;
      for (let j = 0; j < cmpLen; j += stride) {
        const t = input[anchor + j];
        const c = input[cand + j];
        dot += t * c;
        candEnergy += c * c;
      }
      const corr = dot / (Math.sqrt(tplEnergy * candEnergy) + 1e-9);
      if (corr > coarseCorr) {
        coarseCorr = corr;
        coarseLag = lag;
      }
    }

    // Stage 2: sample-accurate fine refinement
    const fineMin = Math.max(minLag, coarseLag - coarseStep);
    const fineMax = Math.min(maxLag, coarseLag + coarseStep);
    let bestLag = coarseLag;
    let bestCorr = -Infinity;
    for (let lag = fineMin; lag <= fineMax; lag++) {
      const cand = anchor + dir * lag;
      let dot = 0;
      let candEnergy = 0;
      for (let j = 0; j < cmpLen; j += stride) {
        const t = input[anchor + j];
        const c = input[cand + j];
        dot += t * c;
        candEnergy += c * c;
      }
      const corr = dot / (Math.sqrt(tplEnergy * candEnergy) + 1e-9);
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }

    return { lag: bestLag, corr: bestCorr };
  }

  /**
   * Speech-Adaptive Pitch-Synchronous WSOLA (20ms periodic Hann 50% COLA).
   *
   * Unlike uniform WSOLA (which stretches consonants and inter-syllable gaps, making words
   * like "selamat" sound chopped as "se-la-mat"), this only inserts/removes single exact
   * pitch periods inside steady voiced vowels (high correlation, low ZCR, stable RMS).
   * Consonants, syllable transitions, and brief pauses pass through untouched at 1.0x.
   */
  function timeStretchPcm(rawInput, sampleRate = 48000, stretchFactor = 1.0) {
    if (!rawInput || rawInput.length === 0) return new Float32Array(0);
    const sr = Math.max(8000, Number(sampleRate) || 48000);
    const factor = Math.max(0.75, Math.min(1.5, Number(stretchFactor) || 1.0));
    const input = trimSilence(rawInput, sr);
    const inLen = input.length;

    // 20ms window (even) -> 10ms half-window (50% exact COLA overlap)
    let winLen = Math.round(sr * 0.02);
    if (winLen % 2 !== 0) winLen += 1;
    winLen = Math.max(128, winLen);
    const halfWin = winLen >> 1;

    if (Math.abs(factor - 1.0) < 0.015 || inLen < winLen * 2) {
      const copy = new Float32Array(input);
      return applyEdgeFades(copy, sr);
    }

    // Periodic Hann window: hann[i] + hann[i + halfWin] === 1.0
    const hann = new Float32Array(winLen);
    for (let i = 0; i < winLen; i++) {
      hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / winLen));
    }

    // Measure peak RMS to separate active speech from inter-syllable silence
    let peakRms = 0;
    for (let pos = 0; pos + halfWin <= inLen; pos += halfWin) {
      let s = 0;
      for (let i = 0; i < halfWin; i++) {
        const v = input[pos + i];
        s += v * v;
      }
      const r = Math.sqrt(s / halfWin);
      if (r > peakRms) peakRms = r;
    }
    const activeRmsFloor = Math.max(0.004, peakRms * 0.08);
    const voicedRmsFloor = Math.max(0.008, peakRms * 0.14);

    // Pitch search bounds: 2.3ms (~435 Hz) to 7.8ms (~128 Hz)
    const minLag = Math.max(16, Math.round(sr * 0.0023));
    const maxLag = Math.max(minLag + 16, Math.round(sr * 0.0078));
    const stride = sr >= 32000 ? 2 : 1;

    const stretching = factor > 1.0;
    const owePerFrame = stretching
      ? halfWin * (1 - 1 / factor)
      : halfWin * (1 / factor - 1);

    const maxOutLen = Math.ceil(inLen * Math.max(1.0, factor)) + winLen * 4;
    const out = new Float32Array(maxOutLen);

    // Seed first frame seamlessly
    for (let i = 0; i < winLen && i < inLen; i++) {
      out[i] = input[i] * (i < halfWin ? 1.0 : hann[i]);
    }

    let prevInPos = 0;
    let prevRms = analyzeFrame(input, 0, halfWin, sr).rms;
    let outPos = halfWin;
    let debt = 0;
    let cooldown = 0;
    const maxStart = inLen - winLen;

    while (outPos + winLen < maxOutLen) {
      const naturalPos = prevInPos + halfWin;
      if (naturalPos > maxStart) break;

      const curStats = analyzeFrame(input, naturalPos, halfWin, sr);
      let chosenPos = naturalPos;

      // Accumulate stretch debt only during active speech (never accumulate across dead silence)
      if (curStats.rms >= activeRmsFloor) {
        debt = Math.min(maxLag * 2.0, debt + owePerFrame);
      } else {
        debt *= 0.85;
      }

      // Check whether this frame is a steady voiced vowel (safe & transparent to adjust by 1 pitch period)
      const rmsRatio = prevRms > 1e-5 ? curStats.rms / prevRms : 1.0;
      const isSteadyVoiced =
        curStats.rms >= voicedRmsFloor &&
        curStats.zcHz < 2400 &&
        rmsRatio > 0.55 &&
        rmsRatio < 1.85;

      if (cooldown > 0) {
        cooldown--;
      } else if (isSteadyVoiced && debt >= minLag) {
        if (stretching) {
          const availBack = Math.min(maxLag, naturalPos);
          if (availBack >= minLag) {
            const { lag, corr } = findPitchLag(input, naturalPos, halfWin, minLag, availBack, -1, stride);
            if (corr >= 0.72 && lag >= minLag) {
              chosenPos = naturalPos - lag;
              debt -= lag;
              // Never repeat on two back-to-back frames unless stretchFactor is high
              cooldown = factor > 1.28 ? 0 : 1;
            }
          }
        } else {
          const availFwd = Math.min(maxLag, maxStart - naturalPos);
          if (availFwd >= minLag) {
            const { lag, corr } = findPitchLag(input, naturalPos, halfWin, minLag, availFwd, +1, stride);
            if (corr >= 0.72 && lag >= minLag) {
              chosenPos = naturalPos + lag;
              debt -= lag;
              cooldown = 1;
            }
          }
        }
      }

      for (let i = 0; i < winLen; i++) {
        out[outPos + i] += input[chosenPos + i] * hann[i];
      }

      prevInPos = chosenPos;
      prevRms = curStats.rms;
      outPos += halfWin;
    }

    const finalLen = Math.min(maxOutLen, outPos + halfWin);
    const trimmed = out.subarray(0, finalLen);

    // Gentle peak protection
    let peak = 0;
    for (let i = 0; i < trimmed.length; i++) {
      const a = Math.abs(trimmed[i]);
      if (a > peak) peak = a;
    }
    const result = new Float32Array(trimmed.length);
    const scale = peak > 0.96 ? 0.96 / peak : 1.0;
    for (let i = 0; i < trimmed.length; i++) {
      result[i] = trimmed[i] * scale;
    }

    return applyEdgeFades(result, sr);
  }

  /**
   * Build a short, warm, low-passed studio room impulse response (no metallic echo).
   */
  function createStudioImpulseResponse(ctx, durationSec = 0.12, decay = 3.6) {
    const sr = ctx.sampleRate || 48000;
    const len = Math.max(256, Math.round(sr * durationSec));
    const ir = ctx.createBuffer(2, len, sr);
    for (let ch = 0; ch < 2; ch++) {
      const data = ir.getChannelData(ch);
      let seed = ch === 0 ? 133791 : 424219;
      let lp = 0;
      const lpAlpha = 0.24;
      const preDelay = Math.round(sr * 0.005);
      for (let i = 0; i < len; i++) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const white = (seed / 0xffffffff) * 2 - 1;
        lp += lpAlpha * (white - lp);
        if (i < preDelay) {
          data[i] = 0;
        } else {
          const t = (i - preDelay) / (len - preDelay);
          const env = Math.pow(1 - t, decay) * Math.min(1, (i - preDelay) / (sr * 0.01));
          data[i] = lp * env;
        }
      }
    }
    return ir;
  }

  /**
   * Choose the softest female system voice available for offline Web Speech fallback
   * (avoids Windows defaulting to male voices like Microsoft David / Andika).
   */
  function pickBestFemaleVoice(voices, lang = 'id') {
    if (!Array.isArray(voices) || voices.length === 0) return null;
    const wantJa = String(lang || '').toLowerCase().startsWith('ja');
    const targetPrefix = wantJa ? 'ja' : 'id';

    const femaleHints = /gadis|damayanti|nanami|haruka|ayumi|sayaka|kyoko|aoi|mayu|zira|aria|jenny|samantha|victoria|karen|siri|female|google bahasa indonesia|google 日本語/i;
    const maleHints = /\b(david|mark|andika|ardi|ichiro|keita|alex|daniel|george|male)\b/i;

    const scoreVoice = (v) => {
      const name = String(v && v.name || '');
      const vLang = String(v && v.lang || '').toLowerCase();
      let score = 0;
      if (vLang.startsWith(targetPrefix)) score += 50;
      if (femaleHints.test(name)) score += 35;
      if (maleHints.test(name)) score -= 60;
      if (/neural|natural|online|google/i.test(name)) score += 15;
      return score;
    };

    let best = null;
    let bestScore = -Infinity;
    for (const v of voices) {
      const s = scoreVoice(v);
      if (s > bestScore) {
        bestScore = s;
        best = v;
      }
    }
    return best;
  }

  return {
    trimSilence,
    applyEdgeFades,
    timeStretchPcm,
    createStudioImpulseResponse,
    pickBestFemaleVoice,
  };
});
