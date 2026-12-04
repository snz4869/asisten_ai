import argparse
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


def fmt_ts(sec):
    sec = max(0, int(sec))
    h = sec // 3600
    m = (sec % 3600) // 60
    s = sec % 60
    if h > 0:
        return f"{h:02d}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def main():
    parser = argparse.ArgumentParser(description="Local Offline Whisper Transcriber for Miku Notulen")
    parser.add_argument("--audio", required=True, help="Path to input audio file")
    parser.add_argument("--model", default="small", help="Whisper model size: tiny|base|small|medium|large-v3")
    parser.add_argument("--language", default="id", help="Language code (id|en|auto)")
    parser.add_argument("--out", default="", help="Optional output path for timestamped transcript text")
    args = parser.parse_args()

    audio_path = os.path.abspath(args.audio)
    if not os.path.exists(audio_path):
        emit({"type": "error", "message": f"File audio tidak ditemukan: {audio_path}"})
        sys.exit(1)

    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        emit({
            "type": "error",
            "message": f"faster-whisper belum terpasang di Python ({sys.executable}): {exc}"
        })
        sys.exit(2)

    try:
        emit({
            "type": "status",
            "stage": "loading_model",
            "message": f"Memuat model Whisper '{args.model}' (pertama kali akan download otomatis)..."
        })

        device = "cpu"
        compute_type = "int8"
        try:
            import ctranslate2
            if ctranslate2.get_cuda_device_count() > 0:
                device = "cuda"
                compute_type = "float16"
        except Exception:
            pass

        model = WhisperModel(args.model, device=device, compute_type=compute_type)

        emit({
            "type": "status",
            "stage": "transcribing",
            "message": f"Mentranskrip audio lokal ({device.upper()}/{compute_type})..."
        })

        lang = None if (not args.language or args.language.lower() == "auto") else args.language.lower()
        segments_iter, info = model.transcribe(
            audio_path,
            language=lang,
            beam_size=5,
            vad_filter=True,
            vad_parameters=dict(min_silence_duration_ms=500),
            condition_on_previous_text=True,
        )

        duration = float(getattr(info, "duration", 0.0) or 0.0)
        detected_lang = getattr(info, "language", lang or "unknown")
        emit({
            "type": "info",
            "language": detected_lang,
            "duration": duration,
        })

        lines = []
        seg_count = 0
        for seg in segments_iter:
            text = (seg.text or "").strip()
            if not text:
                continue
            seg_count += 1
            ts_start = fmt_ts(seg.start)
            ts_end = fmt_ts(seg.end)
            line = f"[{ts_start} - {ts_end}] {text}"
            lines.append(line)
            pct = min(99, int((seg.end / duration) * 100)) if duration > 0 else 0
            emit({
                "type": "segment",
                "index": seg_count,
                "start": round(float(seg.start), 2),
                "end": round(float(seg.end), 2),
                "progress": pct,
                "line": line,
                "text": text,
            })

        transcript = "\n".join(lines).strip()
        if args.out:
            os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
            with open(args.out, "w", encoding="utf-8") as f:
                f.write(transcript + ("\n" if transcript else ""))

        emit({
            "type": "done",
            "language": detected_lang,
            "duration": duration,
            "segmentCount": seg_count,
            "transcript": transcript,
            "outPath": args.out,
        })
    except Exception as exc:
        emit({
            "type": "error",
            "message": str(exc),
            "trace": traceback.format_exc(),
        })
        sys.exit(1)


if __name__ == "__main__":
    main()
