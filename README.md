# Absensi QR At-Taqwa Muhammadiyah Jawa Tengah

Aplikasi absensi QR untuk admin dan panitia. Aplikasi dapat dijalankan secara lokal dengan SQLite atau di-deploy ke Vercel dengan database PostgreSQL Neon. Pada deployment Vercel, data tersimpan di Neon dan dapat diakses melalui internet.

## Deploy ke Vercel

1. Push source code ke repository GitHub. File pada `data/`, `certs/`, `.env`, dan `node_modules/` sengaja tidak disertakan.
2. Buat database PostgreSQL di Neon, pilih pooled connection, lalu salin connection string-nya. Jangan masukkan connection string ke GitHub.
3. Import repository GitHub tersebut dari dashboard Vercel. Vercel mendeteksi aplikasi Express dari `server.js`; biarkan Build Command dan Output Directory menggunakan pengaturan otomatis.
4. Gunakan Node.js 22 dan tambahkan environment variables di Vercel:
   - `DATABASE_URL`: connection string Neon (gunakan URL dengan SSL).
   - `SESSION_SECRET`: string acak panjang, misalnya hasil `node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"`.
   - `APP_TIME_ZONE`: opsional; bawaan `Asia/Jakarta`.
5. Deploy. Buka URL HTTPS Vercel dari iPhone, Android, atau komputer. Browser akan meminta izin kamera saat fitur scan digunakan.
6. Pada kunjungan pertama, buat PIN admin 6–12 angka. Setup hanya dapat dilakukan sekali pada database tersebut.

Setelah deployment, data absensi berada di Neon, bukan hanya di laptop. Jangan mengunggah database lokal, sertifikat, atau file `.env` ke GitHub.

### Memindahkan data lokal ke Neon

Jika ingin mempertahankan admin, daftar panitia, dan rekap dari aplikasi lokal:

1. Buat database Neon yang masih kosong.
2. Hentikan server lokal. Dari PowerShell pada komputer yang menyimpan `data/attendance.db`, set connection string dan jalankan migrasi:

   ```powershell
   $env:DATABASE_URL = "CONNECTION_STRING_NEON"
   npm run db:migrate
   ```

3. Masukkan connection string Neon yang sama sebagai `DATABASE_URL` di Vercel, lalu deploy.

Migrasi hanya berjalan jika tabel admin, panitia, dan absensi Neon masih kosong. Migrasi tidak menghapus atau mengubah database lokal. Jangan jalankan ulang setelah data baru dibuat di Neon.

## Menjalankan secara lokal

1. Pasang Node.js 22.
2. Dari folder proyek, jalankan `npm install`.
3. Jalankan `npm start` pada komputer server.
4. Buka `http://localhost:4317` di komputer tersebut. Untuk membuka di HP melalui Wi-Fi yang sama, gunakan `http://ALAMAT-IP-KOMPUTER:4317`.

`localhost` hanya menunjuk ke perangkat yang membuka browser. Aplikasi lokal tidak dapat diakses dari jaringan internet lain.

### Kamera pada HP saat dijalankan lokal

Kamera iPhone dan Android memerlukan HTTPS. Buat sertifikat lokal dengan PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-local-https.ps1
```

Pada iPhone, buka `http://ALAMAT-IP-KOMPUTER:4317/at-taqwa-root.mobileconfig`, pasang profil, lalu aktifkan **Settings > General > About > Certificate Trust Settings > Full Trust** untuk sertifikat At-Taqwa. Buka `https://ALAMAT-IP-KOMPUTER:4318`.

Pada Android, unduh `http://ALAMAT-IP-KOMPUTER:4317/at-taqwa-root.cer`, pasang sebagai CA certificate melalui pengaturan keamanan, lalu buka `https://ALAMAT-IP-KOMPUTER:4318`. Komputer dan HP harus terhubung ke Wi-Fi yang sama. Alternatif lebih mudah adalah deployment Vercel yang sudah menyediakan HTTPS publik.

## Fitur

- Admin membuat satu PIN saat setup pertama; PIN dapat direset dari komputer dengan `npm run admin:reset-pin`.
- Admin menambahkan panitia satu per satu atau secara massal beserta divisinya.
- Username dibuat otomatis dari nama; akun baru menggunakan password awal `attaqwajateng` dan wajib menggantinya saat login pertama.
- Admin dapat mengunduh PDF berisi nama, divisi, username, dan password awal untuk akun yang belum menggantinya. Password yang sudah diganti tidak dapat dipulihkan atau diekspor.
- Panitia melihat persentase dan riwayat kehadiran serta memindai QR dengan kamera.
- Satu QR aktif hanya menerima satu kali absensi, lalu token berubah otomatis. Dashboard admin memeriksa perubahan QR setiap detik.
- Setiap panitia hanya dapat absen sekali per tanggal server.
- Admin melihat rekap harian, mingguan, dan bulanan dengan jumlah hadir per panitia serta detail catatan absensi; catatan, akun panitia, atau seluruh data dapat dihapus dari dashboard.
- Rekap mingguan dan bulanan dapat diunduh oleh admin sebagai PDF atau Excel, dengan sheet ringkasan per panitia dan detail waktu absensi.

Saat menggunakan Vercel, jalankan `npm run admin:reset-pin` dari komputer dengan `DATABASE_URL` Neon yang sama untuk mereset PIN admin.
