# MIKU Anime Desktop Companion untuk AGY CLI

Aplikasi **Desktop Companion Anime** mandiri berbasis **Electron** (tanpa browser) sebagai **tools support** untuk **AGY CLI**.

Aplikasi ini **tidak menggantikan AGY CLI** (tidak ada kolom chat Miku)—melainkan memantau aktivitas AGY CLI Anda secara real-time di background:
- Saat Anda submit prompt di **AGY CLI**, ekspresi anime Miku otomatis berubah ke mode **berpikir** (*thinking*) + menampilkan status proses.
- Saat **AGY CLI** menanyakan sesuatu atau meminta konfirmasi, Miku berubah ke mode **bertanya / konfirmasi** (*asking*) dengan badge `? ASK` dan menampilkan **tombol pilihan interaktif** (+ input jawaban singkat) langsung di bubble Miku — klik pilihan Anda dan Miku akan langsung mengirimkannya ke percakapan AGY CLI yang sama via `agy --conversation`!
- Saat **AGY CLI** selesai menjawab, Miku berubah ke ekspresi **ceria/berbicara** (*speaking*) dan memunculkan **bubble chat response** bergaya anime langsung di sampingnya!

## Fitur Utama
- **4 Ekspresi Anime HD Transparan** (`assets/anime/miku_idle.png`, `miku_thinking.png`, `miku_asking.png`, `miku_speaking.png`) dengan animasi mengambang & pixel-accurate click-through di area kosong.
- **Auto-Sync dengan AGY CLI (Zero Setup):** Otomatis memantau transcript percakapan AGY CLI di `%USERPROFILE%\.gemini\antigravity-cli\brain` (juga mendukung `antigravity` & `antigravity-ide`), serta bisa diubah foldernya lewat **Pengaturan** saat pindah perangkat.
- **Bubble Chat Response Bergaya Anime:** Menampilkan kutipan prompt Anda, isi jawaban AGY (format Markdown + tombol Copy kode & teks), serta navigasi riwayat (`‹ ›`) untuk melihat beberapa jawaban terakhir.
- **Konfirmasi `run_command` langsung di Miku (AGY `PreToolUse` Hook):** Aktifkan lewat klik kanan Miku → **Pengaturan** → **Aktifkan Hook AGY**. Saat AGY CLI hendak menjalankan perintah terminal, Miku otomatis masuk ke mode bertanya (`? ASK`) menampilkan isi perintah dengan tombol **✓ Izinkan (Run)**, **✕ Tolak**, atau **⌨ Pilih di CLI**. Jika Miku sedang tidak jalan, otomatis kembali normal ke CLI.
- **Interaksi Desktop Mudah:**
  - **Klik Miku** atau tekan **`Ctrl + Shift + M`** → Tampilkan / sembunyikan bubble response AGY terakhir.
  - **Drag (seret) Miku** → Pindahkan ke posisi mana saja di layar (bubble ikut mengikuti & posisi tersimpan).
  - **Klik kanan Miku** → Menu cepat (Pengaturan Path AGY, Ukuran Karakter, Always on Top, Keluar).

## Cara Menjalankan
1. **Tanpa jendela terminal:** Klik dua kali **[Miku-Desktop.vbs](Miku-Desktop.vbs)** (atau `Miku-Desktop.bat`).
2. **Lewat terminal:**
   ```cmd
   npm start
   ```
   *(Di PowerShell: `npm.cmd start`)*
