-- ============================================================
-- 틈캠(TeumCam) — Supabase 테이블 + RLS 보안 정책
-- Supabase 대시보드 → SQL Editor → New query 에 전체 복사 → Run
-- (여러 번 실행해도 안전하도록 작성됨)
-- ============================================================

-- 1) 사용자당 1행: 시간표·통학 설정·할 일·식사/휴식 상태·되찾은 시간 기록을 JSON 한 덩어리로 저장
create table if not exists public.teumcam_states (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  state      jsonb       not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  constraint teumcam_states_state_is_object check (jsonb_typeof(state) = 'object'),
  constraint teumcam_states_state_size      check (pg_column_size(state) < 1000000)  -- 약 1MB 상한
);

comment on table public.teumcam_states is '틈캠 사용자별 클라우드 동기화 데이터 (RLS: 본인 행만 접근)';

-- 2) updated_at 자동 갱신
create or replace function public.teumcam_touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists teumcam_states_touch on public.teumcam_states;
create trigger teumcam_states_touch
  before insert or update on public.teumcam_states
  for each row execute function public.teumcam_touch_updated_at();

-- 3) Row Level Security 활성화 (정책이 없으면 아무도 접근 못 하는 "기본 차단" 상태)
alter table public.teumcam_states enable row level security;

-- 4) 권한: 비로그인(anon)은 완전 차단, 로그인 사용자만 CRUD 권한 부여(+RLS로 본인 행만)
revoke all on public.teumcam_states from anon;
revoke all on public.teumcam_states from authenticated;
grant select, insert, update, delete on public.teumcam_states to authenticated;

-- 5) 정책: 로그인한 본인(auth.uid() = user_id)만 조회·추가·수정·삭제
--    (select auth.uid()) 형태는 행마다 함수를 재호출하지 않아 더 빠른 Supabase 권장 패턴입니다.
drop policy if exists "teumcam_states_select_own" on public.teumcam_states;
create policy "teumcam_states_select_own"
  on public.teumcam_states for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "teumcam_states_insert_own" on public.teumcam_states;
create policy "teumcam_states_insert_own"
  on public.teumcam_states for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "teumcam_states_update_own" on public.teumcam_states;
create policy "teumcam_states_update_own"
  on public.teumcam_states for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "teumcam_states_delete_own" on public.teumcam_states;
create policy "teumcam_states_delete_own"
  on public.teumcam_states for delete
  to authenticated
  using ((select auth.uid()) = user_id);

-- 확인용(선택): 아래 결과에서 rowsecurity = true 여야 합니다.
-- select tablename, rowsecurity from pg_tables where schemaname = 'public' and tablename = 'teumcam_states';
