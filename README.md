# MIKU Anime Desktop Companion untuk AGY CLI

Aplikasi **Desktop Companion Anime** mandiri berbasis **Electron** (tanpa browser) sebagai **tools support** untuk **AGY CLI**.

Aplikasi ini **tidak menggantikan AGY CLI** (tidak ada kolom chat Miku)—melainkan memantau aktivitas AGY CLI Anda secara real-time di background:
- Saat Anda submit prompt di **AGY CLI**, ekspresi anime Miku otomatis berubah ke mode **berpikir** (*thinking*) + menampilkan status proses.
- Saat **AGY CLI** menanyakan sesuatu atau meminta konfirmasi, Miku berubah ke mode **bertanya / konfirmasi** (*asking*) dengan badge `? ASK` dan menampilkan **tombol pilihan interaktif** (+ input jawaban singkat) langsung di bubble Miku — klik pilihan Anda dan Miku akan langsung mengirimkannya ke percakapan AGY CLI yang sama via `agy --conversation`!
- Saat **AGY CLI** selesai menjawab, Miku berubah ke ekspresi **ceria/berbicara** (*speaking*) dan memunculkan **bubble chat response** bergaya anime langsung di sampingnya!

## Fitur Utama
- **Mode Live2D VTuber Asli (Default — PixiJS + Cubism Core):**
  - Menggunakan model Live2D Cubism 4 gratis bawaan (**Mao** dari `Live2D/CubismWebSamples`, 100% offline di `assets/live2d/Mao/`).
  - Gerakan VTuber nyata: **berkedip otomatis**, **bernapas**, **physics rambut & pakaian**, **mata & kepala mengikuti kursor desktop (Eye Tracking)**, **lip-sync mulut saat menjawab**, serta **ekspresi & motion otomatis** untuk 4 mode AGY (`idle`, `thinking`, `asking`, `speaking`).
  - **Dukung Model Custom (`.model3.json`):** Jika Anda punya/download model Live2D Hatsune Miku atau karakter lain, cukup pilih file `.model3.json` lewat **Pengaturan** → langsung terpasang!
- **Mode Anime Miku 2D (4 Ekspresi PNG):** Tetap tersedia dan bisa di-switch 1 klik lewat klik kanan → **Mode Karakter** atau **Pengaturan**.
- **Auto-Sync dengan AGY CLI (Zero Setup):** Otomatis memantau transcript percakapan AGY CLI di `%USERPROFILE%\.gemini\antigravity-cli\brain` (juga mendukung `antigravity` & `antigravity-ide`), serta bisa diubah foldernya lewat **Pengaturan** saat pindah perangkat.
- **Bubble Chat Response Bergaya Anime:** Menampilkan kutipan prompt Anda, isi jawaban AGY (format Markdown + tombol Copy kode & teks), serta navigasi riwayat (`‹ ›`) untuk melihat beberapa jawaban terakhir.
- **Konfirmasi `run_command` langsung di Miku (AGY `PreToolUse` Hook):** Aktifkan lewat klik kanan Miku → **Pengaturan** → **Aktifkan Hook AGY**. Saat AGY CLI hendak menjalankan perintah terminal, Miku otomatis masuk ke mode bertanya (`? ASK`) menampilkan isi perintah dengan tombol **✓ Izinkan (Run)**, **✕ Tolak**, atau **⌨ Pilih di CLI**. Jika Miku sedang tidak jalan, otomatis kembali normal ke CLI.
- **Interaksi Desktop Mudah:**
  - **Klik Miku** atau tekan **`Ctrl + Shift + M`** → Tampilkan / sembunyikan bubble response AGY terakhir.
  - **Drag (seret) Miku** → Pindahkan ke posisi mana saja di layar (bubble ikut mengikuti & posisi tersimpan).
  - **Klik kanan Miku** → Menu cepat (Pengaturan Path AGY, Ukuran Karakter, Always on Top, Keluar).

## Instalasi 1 Klik di Device Baru (Windows)
Setelah `git clone` repository ini di perangkat baru, cukup **klik dua kali [Install-Miku.bat](Install-Miku.bat)** — semua kebutuhan akan dicek, dipasang, lalu Miku/Mao langsung dijalankan otomatis:

| Komponen | Keterangan |
|---|---|
| **Node.js LTS (>= v18)** | Dipasang otomatis lewat `winget` jika belum ada |
| **Git** | Dipasang otomatis lewat `winget` jika belum ada (untuk Git Changes & Rollback) |
| **AGY CLI (`agy.exe`)** | Dipasang otomatis dari installer resmi `https://antigravity.google/cli/install.ps1` |
| **npm + Electron** | `npm ci` (fallback `npm install`) + download binary `electron.exe` |
| **Python 3 + Audio/Whisper** | Dipasang lewat `winget` + `pip install -r requirements.txt` (`numpy`, `praat-parselmouth`, `faster-whisper`) |
| **Model Suara Neural** | Menyalin custom voice Mao dari `setup/voice-assets/` & mengunduh model ONNX `supertonic-3` + `pocket-tts-id` dari HuggingFace ke `%APPDATA%\miku-agy-neon-high\models\` |
| **Shortcut Desktop** | Membuat shortcut `MIKU-01 Companion` di Desktop |

> **Catatan login pertama kali:** Pada perangkat baru, jalankan `agy` sekali di terminal baru untuk login akun Google Anda.

Opsi lanjutan lewat PowerShell / CMD (opsional):
```cmd
Install-Miku.bat -SkipPython
Install-Miku.bat -SkipModels
Install-Miku.bat -NoLaunch
Install-Miku.bat -Force
```

## Cara Menjalankan
1. **Tanpa jendela terminal:** Klik dua kali **[Miku-Desktop.vbs](Miku-Desktop.vbs)** (atau `Miku-Desktop.bat`).
2. **Lewat terminal:**
   ```cmd
   npm start
   ```
   *(Di PowerShell: `npm.cmd start`)*
