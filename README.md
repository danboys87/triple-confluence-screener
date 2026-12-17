# Triple Confluence Screener

Bot strategi Triple Confluence Screener Signal, versi repo dari Space-nya.
**Default paper/dry-run.** Modul live spot Bitget tersedia tapi hanya aktif
bila `LIVE_TRADING=true` dan ketiga key Bitget lengkap di environment;
tanpa itu bot jalan paper seperti biasa dan tidak menyentuh endpoint
private. **Modul live belum teruji dengan order asli** — uji kecil dulu.

## Strategi

- Spot Bitget, timeframe **4 jam**, long-only, universe **Top 150 Marketcap**
  (CoinGecko, cache maks 1x/hari; stablecoin, XAUT/PAXG, tokenized stock/ETF,
  dan wrapped/staking dibuang; dipetakan ke pair spot USDT Bitget).
- Tiga mesin searah dalam jendela 5 bar dari **candle tertutup**: Cardwell RSI
  (RSI14, fast 9, slow 45, Kalman), Adaptive RSI (channel 14, signal 14 Kalman
  + Supertrend ATR14 factor 2), market-structure break swing 5 candle tiap sisi.
- Entry referensi `close[1]`; SL lebih ketat antara 1,5 ATR atau jarak swing
  berlawanan + buffer 0,25 ATR; TP1/TP2/TP3 = 1R/2R/3R.
- Status sinyal: **Layak** geseran harga pasar dari `close[1]` ≤ 0,25R,
  **Tunggu** 0,25–1R, **Terlambat** > 1R atau TP1 referensi sudah tersentuh.
  Entry hanya Layak berumur ≤ 2 candle, skor ranking 0–100 tertinggi,
  maks 1 posisi. Filter entry bisa diklik di tab Strategi dashboard:
  likuiditas (toggle nyala/mati, default nyala; ambang volume 24 jam
  ≥500 ribu / ≥1 juta / ≥2 juta USDT, default 1 juta) dan tren EMA50
  harian (toggle, default mati; nyala = entry hanya di atas EMA50 dari
  candle harian tertutup, data tidak cukup = tidak dibuka). Kartu sinyal
  menyebut filter yang menggagalkan beserta nilai aktualnya.
- Entry paper di harga pasar saat scan, SL/TP digeser jarak R sama.
  Exit: SL -1R, setelah TP1 stop impas di entry, exit penuh sesuai
  pilihan tab Strategi: **TP2 +2R (default) atau TP3 +3R**, tinggal klik.
  Aturan exit terkunci saat posisi dibuka — mengganti setting tidak
  mengubah posisi yang sedang terbuka (posisi lama tanpa catatan target
  = TP2). Fee estimasi spot 0,1%/sisi dipotong terpisah.
- Modal: **tetap** 50 USDT per posisi (default), atau **compounding**
  persen equity (pilihan 25/50/75/100%, default 100%). Equity = 50 + PnL
  close. Mode dan persen bisa diganti dari dashboard, berlaku posisi
  berikutnya, tersimpan di `DATA_DIR/settings.json`.

## Ritme

- Scan tiap 4 jam, 1 menit setelah candle tutup:
  03.01/07.01/11.01/15.01/19.01/23.01 WIB (penjadwalan internal bot).
- Cek posisi tiap 5 menit (exit SL/impas/TP2-atau-TP3 terkunci di harga live).
- Screener tetap jalan walau ada posisi; auto-open hanya bila slot kosong.

## Dashboard

Tab Dashboard/Screener/Posisi/Strategi, gelap dan ringkas: kartu
equity/PnL close/menang-kalah-impas, kartu posisi terbuka dengan PnL
floating dan tombol tutup manual (konfirmasi), kontrol modal
tetap/compounding, kontrol filter likuiditas/EMA50 dan exit TP2/TP3 di
tab Strategi (tersimpan di `settings.json`, berlaku scan/posisi
berikutnya), screener hanya sinyal Layak + Tunggu (Terlambat
disembunyikan, jumlahnya disebut), riwayat close. Badge **PAPER**/**LIVE** selalu tampil sesuai mode. `/health` terbuka, `/api/status` JSON.

Mengubah setting dan close manual butuh `DASHBOARD_PASSWORD` terpasang
(Basic Auth, username bebas). Tanpa password, dashboard hanya bisa dibaca
dan tombol perubahan nonaktif.

## Menjalankan lokal

```bash
npm test
DASHBOARD_PASSWORD=rahasia npm start
# buka http://localhost:3000
```

Salin `.env.example` sebagai acuan variable; bot membaca environment
langsung (tidak ada file `.env` yang dimuat otomatis).

## Deploy Railway

1. Hubungkan repo ini ke service Railway baru (satu replica saja).
2. Tambahkan **Volume**, tempel ke service, mount path `/data`.
3. Isi Variables:
   - `DATA_DIR=/data`
   - `DASHBOARD_PASSWORD=<password kuat>` (wajib, dashboard publik)
   - opsional: `POSITION_USDT`, `COMPOUNDING`, `COMPOUND_PCT`,
     `LIQUIDITY_FILTER`, `MIN_VOLUME_24H_USDT`, `TREND_FILTER_EMA50`,
     `EXIT_TARGET_R` (2/3) sebagai default awal filter/exit — sesudah
     diubah dari dashboard, setting tersimpan yang berlaku,
     `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` untuk notifikasi buka/tutup.
4. Deploy. Tanpa Volume/`DATA_DIR=/data`, state (posisi, riwayat, setting)
   hilang setiap redeploy.

Buku paper di sini terpisah dari Space; jangan campurkan statistiknya.
Hasil paper belum kena slippage, jadi angka live akan lebih buruk dari
buku paper ini.

## Live (opsional, belum teruji order asli)

Bot siap live tinggal konfigurasi Railway, tapi **modul live belum pernah
mengirim order asli**; endpoint/field mengikuti dokumentasi Bitget API v2
spot dan test mock. Perlakukan deploy live pertama sebagai uji kecil.

Syarat sebelum `LIVE_TRADING=true`:

1. **Repo dibuat private** dulu.
2. **Service + Volume terpisah** dari paper, `DATA_DIR=/data` bersih.
   Bot menolak start bila state paper terdeteksi saat live (dan sebaliknya).
3. **Sub-account Bitget khusus bot**, API key **Read + Trade saja, tanpa
   Withdraw/Transfer**, saldo hanya dana uji. Key diisi Danang sendiri
   sebagai Railway Variables — jangan pernah di repo/chat:
   - `LIVE_TRADING=true`
   - `BITGET_API_KEY`, `BITGET_API_SECRET`, `BITGET_API_PASSPHRASE`
   - `DASHBOARD_PASSWORD` (wajib, dashboard publik)
   - opsional pengaman: `KILL_SWITCH=false`, `MAX_DAILY_LOSS_USDT=10`,
     `MAX_SLIPPAGE_PCT=1`, `POSITION_USDT` kecil dulu (mis. 10–20).
4. Satu replica saja.

Perilaku live:

- Market buy by quote amount (USDT), market sell seluruh qty posisi
  (floor ke `quantityPrecision` simbol), `clientOid` deterministik dari
  sinyal/posisi: error jaringan dicek ke order existing dulu, tidak
  kirim ulang membabi buta. Order belum final ditandai pending dan
  memblokir open baru sampai jelas.
- Sebelum open: rekonsiliasi saldo USDT cukup, tidak ada order terbuka
  atau saldo coin tak dikenal (aset tak dikenal tidak disentuh, open
  diblokir), simbol online dan modal di atas `minTradeUSDT`.
- Saat start: posisi terbuka di state diverifikasi ke saldo exchange.
- Exit SL/impas/TP2-atau-TP3 (terkunci saat posisi dibuka) dari cek
  posisi 5 menit yang sama; PnL riwayat dari
  fill aktual (harga rata-rata + fee order detail bila tersedia).
- `KILL_SWITCH=true` memblokir open baru, exit tetap jalan.
  `MAX_DAILY_LOSS_USDT` menghentikan open baru setelah rugi close harian
  melewati batas. `MAX_SLIPPAGE_PCT` hanya deteksi + log peringatan:
  order market yang sudah terisi tidak bisa dibatalkan.
- Dashboard badge **LIVE** merah, tab Strategi menampilkan pengaman aktif,
  key tidak pernah ditampilkan/dilog.
