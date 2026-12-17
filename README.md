# Triple Confluence Screener (paper)

Bot **dry-run/paper** strategi Triple Confluence Screener Signal, versi repo
dari Space-nya. **Tidak ada live trading di repo ini**: tidak ada API key,
tidak ada order asli, hanya data publik Bitget + CoinGecko dan buku paper.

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
  Entry paper hanya Layak berumur ≤ 2 candle, skor ranking 0–100 tertinggi,
  maks 1 posisi. Filter likuiditas volume 24 jam ≥ 1.000.000 USDT.
  Filter tren EMA50 harian tersedia sebagai opsi, default mati.
- Entry paper di harga pasar saat scan, SL/TP digeser jarak R sama.
  Exit: SL -1R, setelah TP1 stop impas di entry, exit penuh TP2 +2R
  (TP3 hanya referensi). Fee estimasi spot 0,1%/sisi dipotong terpisah.
- Modal: **tetap** 50 USDT per posisi (default), atau **compounding**
  persen equity (pilihan 25/50/75/100%, default 100%). Equity = 50 + PnL
  close. Mode dan persen bisa diganti dari dashboard, berlaku posisi
  berikutnya, tersimpan di `DATA_DIR/settings.json`.

## Ritme

- Scan tiap 4 jam, 1 menit setelah candle tutup:
  03.01/07.01/11.01/15.01/19.01/23.01 WIB (penjadwalan internal bot).
- Cek posisi tiap 5 menit (exit SL/impas/TP2 di harga live).
- Screener tetap jalan walau ada posisi; auto-open hanya bila slot kosong.

## Dashboard

Tab Dashboard/Screener/Posisi/Strategi, gelap dan ringkas: kartu
equity/PnL close/menang-kalah-impas, kartu posisi terbuka dengan PnL
floating dan tombol tutup manual (konfirmasi), kontrol modal
tetap/compounding, screener hanya sinyal Layak + Tunggu (Terlambat
disembunyikan, jumlahnya disebut), riwayat close. Badge **PAPER** selalu
tampil. `/health` terbuka, `/api/status` JSON.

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
     `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` untuk notifikasi buka/tutup.
4. Deploy. Tanpa Volume/`DATA_DIR=/data`, state (posisi, riwayat, setting)
   hilang setiap redeploy.

Buku paper di sini terpisah dari Space; jangan campurkan statistiknya.
Hasil paper belum kena slippage, jadi angka live (kalau suatu hari dibuat)
akan lebih buruk dari buku ini.
