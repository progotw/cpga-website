-- 秘書處對報名的註記
--
-- entries.admin_note 原本就存在，註解寫「棋士看不到」，但那是做不到的：
-- entries_read 的條件是 user_id = auth.uid() or is_admin()，而 RLS 是列級的，
-- 不管欄位。棋士讀自己那一列時 admin_note 會一起拿到——介面上看不到，
-- 用 API 取得到。秘書處如果在裡面寫坦白的話，等於寫給當事人看。
-- （寫入倒是擋得很牢：三個觸發器都強制 new.admin_note := old.admin_note。）
--
-- 所以註記改放這張管理員專屬的表。棋士對它沒有任何政策，連自己的都讀不到。
--
-- entries.admin_note 不動：有三個安全性觸發器引用它，拿掉要一併改寫那三個
-- 函式，在報名進行中的線上系統上風險太高。那個欄位從來沒有任何介面寫過，
-- 留著是空的，只把註解改掉，避免日後有人以為它能用。

create table if not exists public.entry_admin_notes (
  entry_id   bigint primary key references public.entries(id) on delete cascade,
  note       text not null default '',
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users,

  constraint entry_admin_notes_len check (length(note) <= 1000)
);

comment on table public.entry_admin_notes is
  '秘書處對個別報名的內部註記。只有管理員讀得到，棋士看不到自己的那一筆。';

alter table public.entry_admin_notes enable row level security;

-- 只給管理員，連 select 都是。棋士沒有任何政策＝讀不到也寫不了。
drop policy if exists entry_admin_notes_admin on public.entry_admin_notes;
create policy entry_admin_notes_admin on public.entry_admin_notes
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- 既有資料搬過來。沒有介面寫過，實務上應該一筆都沒有，
-- 但真的有就不能弄丟，所以照搬。
insert into public.entry_admin_notes (entry_id, note)
select id, admin_note
from public.entries
where coalesce(admin_note, '') <> ''
on conflict (entry_id) do nothing;

comment on column public.entries.admin_note is
  '已停用，改放 entry_admin_notes。這裡擋得住寫入，但棋士讀自己那一列時'
  ' 會連這個欄位一起拿到，所以不能放內部註記。';
