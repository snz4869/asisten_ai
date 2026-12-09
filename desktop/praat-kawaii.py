import base64
import io
import json
import os
import sys
import tempfile
import numpy as np
import parselmouth
from parselmouth.praat import call


def normalize_soft_loudness(samples: np.ndarray, target_rms: float = 0.145, max_gain: float = 4.5) -> np.ndarray:
    if samples.size == 0:
        return samples
    active = samples[np.abs(samples) > 0.006]
    if active.size < 64:
        return samples
    rms = float(np.sqrt(np.mean(active * active)))
    gain = min(max_gain, max(0.5, target_rms / max(0.015, rms)))
    out = samples * gain
    # Soft-knee ceiling keeps peaks strictly <= 0.80 (full clear volume, zero digital clipping)
    abs_out = np.abs(out)
    over = abs_out > 0.64
    if np.any(over):
        out[over] = np.sign(out[over]) * (0.64 + 0.16 * np.tanh((abs_out[over] - 0.64) / 0.24))
    return out


def process_wav_bytes(
    wav_bytes: bytes,
    formant_ratio: float = 1.11,
    pitch_median: float = 280.0,
    pitch_range: float = 1.12,
    duration_factor: float = 1.03,
    low_pass_hz: float = 9200.0,
) -> bytes:
    tmp_in = None
    tmp_out = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f_in:
            f_in.write(wav_bytes)
            tmp_in = f_in.name

        snd = parselmouth.Sound(tmp_in)
        shifted = call(
            snd,
            "Change gender",
            90.0,
            520.0,
            float(formant_ratio),
            float(pitch_median),
            float(pitch_range),
            float(duration_factor),
        )
        if low_pass_hz and low_pass_hz > 1000:
            shifted = call(shifted, "Filter (pass Hann band)", 105.0, float(low_pass_hz), 100.0)

        vals = shifted.values[0].astype(np.float64)
        sr = int(round(shifted.sampling_frequency))
        vals = normalize_soft_loudness(vals, target_rms=0.145, max_gain=4.5)

        # Gentle 12ms fade-in & 18ms fade-out for zero boundary clicks
        fi = min(int(sr * 0.012), vals.size // 4)
        fo = min(int(sr * 0.018), vals.size // 4)
        if fi > 1:
            vals[:fi] *= 0.5 * (1.0 - np.cos(np.pi * np.arange(fi) / fi))
        if fo > 1:
            vals[-fo:] *= 0.5 * (1.0 - np.cos(np.pi * np.arange(fo)[::-1] / fo))

        out_snd = parselmouth.Sound(vals, sampling_frequency=sr)
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f_out:
            tmp_out = f_out.name
        out_snd.save(tmp_out, "WAV")
        with open(tmp_out, "rb") as rf:
            return rf.read()
    finally:
        for p in (tmp_in, tmp_out):
            if p and os.path.exists(p):
                try:
                    os.unlink(p)
                except OSError:
                    pass


def main():
    # Signal ready to parent Node process
    sys.stdout.write(json.dumps({"ready": True}) + "\n")
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if req.get("cmd") == "quit":
                break
            wav_b64 = req.get("wavBase64", "")
            wav_in = base64.b64decode(wav_b64)
            wav_out = process_wav_bytes(
                wav_in,
                formant_ratio=float(req.get("formant", 1.11)),
                pitch_median=float(req.get("pitchMedian", 280.0)),
                pitch_range=float(req.get("pitchRange", 1.12)),
                duration_factor=float(req.get("duration", 1.03)),
                low_pass_hz=float(req.get("lowPassHz", 9200.0)),
            )
            resp = {"id": req_id, "ok": True, "wavBase64": base64.b64encode(wav_out).decode("ascii")}
        except Exception as exc:
            resp = {"id": req_id, "ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
