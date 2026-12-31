import json
import os
import sys
import traceback
import wave

try:
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)
except Exception:
    pass


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def load_audio_input(audio_path):
    """Load 16kHz mono 16-bit PCM WAV directly with stdlib wave (avoids PyAV version breaks)."""
    try:
        with wave.open(audio_path, "rb") as wf:
            if wf.getnchannels() == 1 and wf.getsampwidth() == 2 and wf.getframerate() == 16000:
                import numpy as np
                raw = wf.readframes(wf.getnframes())
                if not raw:
                    return np.zeros(0, dtype=np.float32)
                return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    except Exception:
        pass
    return audio_path


def run_transcribe(model, audio_input, lang):
    return model.transcribe(
        audio_input,
        language=lang,
        task="transcribe",
        beam_size=5,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 400},
        condition_on_previous_text=False,
    )


def main():
    cached_model = None
    cached_model_name = None
    preferred_device = "cpu"
    preferred_compute = "int8"

    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            preferred_device = "cuda"
            preferred_compute = "float16"
    except Exception:
        pass

    active_device = preferred_device
    active_compute = preferred_compute

    emit({"ready": True, "device": active_device, "computeType": active_compute})

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue

        if req.get("op") == "quit":
            break

        req_id = req.get("id")
        audio_path = os.path.abspath(str(req.get("audio") or ""))
        model_name = str(req.get("model") or "small").strip() or "small"
        lang_raw = str(req.get("language") or "id").strip().lower()
        lang = None if (not lang_raw or lang_raw == "auto") else lang_raw

        if not audio_path or not os.path.exists(audio_path):
            emit({"id": req_id, "ok": False, "error": f"File audio tidak ditemukan: {audio_path}"})
            continue

        try:
            if cached_model is None or cached_model_name != model_name:
                from faster_whisper import WhisperModel
                emit({
                    "type": "status",
                    "stage": "loading_model",
                    "message": f"Memuat model Whisper '{model_name}'...",
                })
                try:
                    cached_model = WhisperModel(model_name, device=active_device, compute_type=active_compute)
                    cached_model_name = model_name
                except Exception:
                    if active_device == "cuda":
                        active_device = "cpu"
                        active_compute = "int8"
                        emit({
                            "type": "status",
                            "stage": "loading_model",
                            "message": f"CUDA tidak siap — beralih ke CPU untuk '{model_name}'...",
                        })
                        cached_model = WhisperModel(model_name, device=active_device, compute_type=active_compute)
                        cached_model_name = model_name
                    else:
                        raise

            emit({
                "type": "status",
                "stage": "transcribing",
                "message": f"Mentranskrip ({(lang or 'auto').upper()} · Whisper)...",
            })

            audio_input = load_audio_input(audio_path)

            try:
                segments_iter, info = run_transcribe(cached_model, audio_input, lang)
                parts = []
                for seg in segments_iter:
                    txt = (getattr(seg, "text", "") or "").strip()
                    if txt:
                        parts.append(txt)
            except Exception:
                if active_device == "cuda":
                    from faster_whisper import WhisperModel
                    active_device = "cpu"
                    active_compute = "int8"
                    emit({
                        "type": "status",
                        "stage": "loading_model",
                        "message": f"CUDA error saat transkrip — beralih ke CPU untuk '{model_name}'...",
                    })
                    cached_model = WhisperModel(model_name, device=active_device, compute_type=active_compute)
                    cached_model_name = model_name
                    segments_iter, info = run_transcribe(cached_model, audio_input, lang)
                    parts = []
                    for seg in segments_iter:
                        txt = (getattr(seg, "text", "") or "").strip()
                        if txt:
                            parts.append(txt)
                else:
                    raise

            full_text = " ".join(parts).strip()
            emit({
                "id": req_id,
                "ok": True,
                "text": full_text,
                "language": getattr(info, "language", lang or "unknown"),
                "device": active_device,
                "duration": round(float(getattr(info, "duration", 0.0) or 0.0), 2),
            })
        except Exception as exc:
            emit({
                "id": req_id,
                "ok": False,
                "error": str(exc),
                "trace": traceback.format_exc()[-600:],
            })


if __name__ == "__main__":
    main()
