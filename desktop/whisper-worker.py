import json
import os
import sys
import traceback

try:
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)
except Exception:
    pass


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def main():
    cached_model = None
    cached_model_name = None
    device = "cpu"
    compute_type = "int8"

    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            device = "cuda"
            compute_type = "float16"
    except Exception:
        pass

    emit({"ready": True, "device": device, "computeType": compute_type})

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
        model_name = str(req.get("model") or "base").strip() or "base"
        lang_raw = str(req.get("language") or "id").strip().lower()
        lang = None if (not lang_raw or lang_raw == "auto") else lang_raw

        if not audio_path or not os.path.exists(audio_path):
            emit({"id": req_id, "ok": False, "error": f"File audio tidak ditemukan: {audio_path}"})
            continue

        try:
            if cached_model is None or cached_model_name != model_name:
                from faster_whisper import WhisperModel
                cached_model = WhisperModel(model_name, device=device, compute_type=compute_type)
                cached_model_name = model_name

            segments_iter, info = cached_model.transcribe(
                audio_path,
                language=lang,
                beam_size=5,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 400},
                condition_on_previous_text=False,
            )

            parts = []
            for seg in segments_iter:
                txt = (getattr(seg, "text", "") or "").strip()
                if txt:
                    parts.append(txt)

            full_text = " ".join(parts).strip()
            emit({
                "id": req_id,
                "ok": True,
                "text": full_text,
                "language": getattr(info, "language", lang or "unknown"),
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
