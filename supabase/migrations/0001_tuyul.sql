-- Tuyul Trader — migrasi Supabase 0001 (idempoten, aman dijalankan ulang).
--
-- Seluruh state aplikasi (user, bot, posisi, order, transaksi,
-- pengaturan, audit, kredensial exchange TERENKRIPSI, hash kata sandi
-- login, sesi, state engine) disimpan sebagai satu dokumen JSONB di
-- baris id=1 tabel tuyul_state. API serverless Vercel membaca/menulis
-- lewat REST dengan service-role key (server-only).
--
-- Keamanan: RLS aktif TANPA policy publik -> role anon/authenticated
-- tidak bisa membaca/menulis sama sekali. Hanya service-role (yang
-- melewati RLS) dari server Vercel yang bisa mengakses. Jangan buat
-- policy publik untuk tabel ini dan jangan taruh service-role key di
-- frontend.
--
-- Cara jalan: Supabase dashboard -> SQL Editor -> tempel file ini -> Run.

create table if not exists public.tuyul_state (
  id         integer primary key check (id = 1),
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.tuyul_state enable row level security;

revoke all on table public.tuyul_state from anon;
revoke all on table public.tuyul_state from authenticated;

comment on table public.tuyul_state is
  'Tuyul Trader: snapshot state aplikasi (JSONB, satu baris id=1). Akses hanya service-role dari server; RLS aktif tanpa policy publik.';
