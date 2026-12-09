// Syarat, Privasi, dan disclaimer risiko Tuyul Trader.
// Versi teks ini harus sama dengan TERMS_VERSION di server
// (src/server/auth.ts); naikkan keduanya bila isi berubah.
export const LEGAL_VERSION = "2026-12-10-v1";

export function LegalText() {
  return (
    <div className="legal-text">
      <p className="muted small">Versi {LEGAL_VERSION} · berlaku sejak 10 Desember 2026</p>

      <h3>Syarat penggunaan</h3>
      <ul>
        <li>
          Tuyul Trader adalah alat bantu bot trading <strong>paper (simulasi) dan
          Binance Testnet</strong>. Mode live/uang asli terkunci dan tidak ada fitur
          withdrawal. Saldo paper bukan uang asli dan tidak bisa dicairkan.
        </li>
        <li>
          Kamu bertanggung jawab atas akunmu: kata sandi, kode pemulihan, 2FA, dan
          API key testnet yang kamu masukkan. Jangan bagikan kode pemulihan ke siapa pun.
        </li>
        <li>
          API key yang boleh dimasukkan hanya key <strong>testnet</strong>. Memasukkan
          key akun live dilarang; server hanya menerimanya sebagai testnet dan order
          live tidak pernah dijalankan.
        </li>
        <li>
          Dilarang menyalahgunakan layanan (spam akun/bot, mencoba mengakses data akun
          lain, membebani server). Kuota bot/akun/sesi berlaku dan bisa diubah operator.
        </li>
        <li>
          Layanan disediakan apa adanya tanpa jaminan ketersediaan. Tick bot bisa
          tertunda/gagal (jaringan, Binance, server); periksa posisi testnet-mu sendiri.
        </li>
      </ul>

      <h3>Disclaimer risiko</h3>
      <ul>
        <li>
          Trading kripto berisiko tinggi, termasuk kehilangan seluruh modal. Hasil
          paper/testnet dan backtest <strong>bukan janji</strong> hasil berikutnya.
        </li>
        <li>
          Bot, rekomendasi strategi, dan indikator adalah alat bantu aturan otomatis,
          bukan nasihat keuangan. Keputusan dan risiko sepenuhnya milikmu.
        </li>
        <li>
          Harga/kurs berasal dari Binance Testnet dan sumber kurs; bisa tertunda,
          berbeda dari pasar live, atau tidak tersedia.
        </li>
      </ul>

      <h3>Privasi</h3>
      <ul>
        <li>
          Data yang disimpan: username, hash kata sandi (scrypt, bukan kata sandi asli),
          hash kode pemulihan, secret 2FA terenkripsi, bot/transaksi paper, pengaturan,
          notifikasi, riwayat login (IP hanya sebagai hash, label perangkat), dan API
          key testnet terenkripsi AES-256-GCM. Secret key tidak pernah ditampilkan lagi.
        </li>
        <li>
          Tidak ada email yang dikumpulkan; reset kata sandi memakai kode pemulihan.
          Data tidak dijual dan tidak dipakai untuk iklan.
        </li>
        <li>
          Kamu bisa mengekspor data akunmu dan menghapus akun beserta datanya dari
          halaman Profil. Penghapusan bersifat permanen.
        </li>
        <li>
          Cookie yang dipakai hanya cookie sesi login (httpOnly). Notifikasi push,
          bila kamu aktifkan, dikirim lewat push service browser perangkatmu.
        </li>
      </ul>
    </div>
  );
}
