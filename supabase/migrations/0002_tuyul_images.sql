-- Tuyul Trader — migrasi Supabase 0002 (idempoten).
-- Gambar (QRIS merchant, bukti pembayaran, foto profil) keluar dari
-- snapshot JSONB tuyul_state ke tabel privat terpisah ini. Snapshot
-- hanya menyimpan path/mime/ukuran/sha256. Akses hanya service-role
-- dari server; RLS aktif tanpa policy publik.
-- Jalankan SEBELUM deploy versi yang memakai tabel ini.

create table if not exists public.tuyul_images (
  path          text primary key,
  kind          text not null,
  owner_user_id integer,
  mime          text not null,
  width         integer,
  height        integer,
  bytes         integer not null,
  sha256        text not null,
  data_url      text not null,
  updated_at    timestamptz not null default now()
);

alter table public.tuyul_images enable row level security;

revoke all on table public.tuyul_images from anon;
revoke all on table public.tuyul_images from authenticated;

comment on table public.tuyul_images is
  'Tuyul Trader: gambar privat (QRIS/bukti/avatar) terpisah dari snapshot state. Akses hanya service-role dari server; RLS aktif tanpa policy publik.';
