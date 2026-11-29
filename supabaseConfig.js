'use strict';

/**
 * supabaseConfig.js — Supabase 클라이언트 설정 (선택 기능: 로그인 + 클라우드 동기화)
 *
 * ┌─ 설정 방법 ──────────────────────────────────────────────────────────────┐
 * │ 1) Supabase 대시보드 → 프로젝트 선택 → Project Settings → API Keys        │
 * │ 2) "Project URL"          을 아래 SUPABASE_URL 에 붙여넣기                │
 * │    (예: https://abcdefghijk.supabase.co)                                  │
 * │ 3) "Publishable key"      를 아래 SUPABASE_PUBLISHABLE_KEY 에 붙여넣기    │
 * │    (예: sb_publishable_xxxxxxxx...  /  구버전 프로젝트는 "anon public" 키) │
 * │                                                                            │
 * │ ⚠️ 절대 넣으면 안 되는 키: "Secret key"(sb_secret_...) / service_role 키   │
 * │    → 브라우저 코드에 노출되면 DB 전체가 뚫려요. (감지되면 자동으로 무시)    │
 * │ ✅ Publishable(anon) 키는 공개돼도 안전해요. 데이터 보호는 RLS 정책이 담당. │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * 두 값이 비어 있거나 잘못돼도(또는 CDN 로딩 실패) 앱은 멈추지 않고
 * 기존 localStorage 로컬 모드로 100% 정상 작동합니다. (로그인 버튼만 비활성 안내)
 */

// 👇 여기에 붙여넣으세요 (따옴표 안에)
const SUPABASE_URL = 'https://uzeizxzfzsgmdmvfshwt.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_F4LpjcXxz0CpFTPhkrd2NA_NdgVB6Rb';

/**
 * TeumSupabase = { client, status, message }
 *   status: 'ok' | 'missing'(값 비어 있음) | 'invalid'(형식/키 종류 오류) | 'no-sdk'(CDN 미로딩) | 'error'
 *   client: 정상일 때만 Supabase 클라이언트, 아니면 null (이 경우 storage.js가 로컬 모드로 동작)
 */
const TeumSupabase = (() => {
  const out = { client: null, status: 'missing', message: '' };
  const fail = (status, message, warn) => {
    out.client = null;
    out.status = status;
    out.message = message;
    try {
      if (typeof console !== 'undefined') (warn ? console.warn : console.info)(`[TeumCam] ${message} → 로컬 모드로 동작해요.`);
    } catch (e) {
      /* 콘솔이 없어도 무시 */
    }
    return out;
  };

  try {
    const url = String(typeof SUPABASE_URL === 'string' ? SUPABASE_URL : '').trim();
    const key = String(typeof SUPABASE_PUBLISHABLE_KEY === 'string' ? SUPABASE_PUBLISHABLE_KEY : '').trim();
    if (!url || !key) return fail('missing', 'Supabase URL/Publishable key가 비어 있어요(supabaseConfig.js)', false);

    let parsed = null;
    try {
      parsed = new URL(url);
    } catch (e) {
      parsed = null;
    }
    if (!parsed || !/^https?:$/.test(parsed.protocol)) return fail('invalid', 'SUPABASE_URL 형식이 올바르지 않아요', true);
    if (/\s/.test(key) || key.length < 20) return fail('invalid', 'SUPABASE_PUBLISHABLE_KEY 형식이 올바르지 않아요', true);

    // 서버 전용 키가 실수로 들어온 경우 즉시 차단
    if (/^sb_secret_/i.test(key)) return fail('invalid', 'Secret key는 브라우저에 쓸 수 없어요. Publishable key를 넣어 주세요', true);
    if (key.split('.').length === 3) {
      try {
        const payload = JSON.parse(atob(key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        if (payload && payload.role === 'service_role') return fail('invalid', 'service_role 키는 브라우저에 쓸 수 없어요. anon/Publishable key를 넣어 주세요', true);
      } catch (e) {
        /* 해석 불가 — 아래 createClient 단계에서 판단 */
      }
    }

    const lib = typeof window !== 'undefined' ? window.supabase : null;
    if (!lib || typeof lib.createClient !== 'function') return fail('no-sdk', 'Supabase JS(CDN)를 불러오지 못했어요', true);

    out.client = lib.createClient(url, key, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    });
    out.status = 'ok';
    out.message = '';
    return out;
  } catch (e) {
    return fail('error', 'Supabase 초기화 중 오류가 발생했어요', true);
  }
})();
