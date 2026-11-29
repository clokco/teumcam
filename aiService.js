'use strict';

/**
 * aiService.js — Gemini 연동 (과제 쪼개기 / 틈새 브리핑 코칭)
 *
 * 호출 우선순위 (모든 공개 함수는 절대 throw 하지 않는다)
 *   1순위  배포 서버 프록시 POST /api/gemini        → 키 입력 없이 바로 실제 AI (Vercel 환경변수 GEMINI_API_KEY)
 *   2순위  설정 탭에 저장한 개인 키로 브라우저 직접 호출 → localhost 로컬 테스트/개인 한도용
 *   3순위  키 없음 또는 오류 → 스마트 규칙 엔진(data.js / TeumCore) 자동 폴백
 *
 * 프롬프트·파싱·정규화는 aiShared.js(서버와 공용)를 사용한다.
 */
const TeumAI = (() => {
  const S = TeumAIShared;
  const PROXY_URL = '/api/gemini';
  const PROXY_TIMEOUT_MS = 15000;
  const DIRECT_TIMEOUT_MS = 20000;

  /* ---------- 공통 ---------- */
  const withKind = (list) => list.map((m) => ({ ...m, kind: TeumData.inferKind(m.title) }));
  /** 호환용: 모델 응답 배열을 정규화 (kind 포함) */
  const sanitize = (list) => withKind(S.sanitizeMissions(list));

  /** file:// 에서는 서버가 없으므로 프록시 호출을 건너뛴다 */
  const proxyReachable = () => !(typeof location !== 'undefined' && location && location.protocol === 'file:');

  async function timedFetch(url, init, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  const bodyOf = (mode, input) => ({ mode, ...input });

  /** 1순위: 배포 서버 프록시. ok:true JSON이 아니면 모두 에러(status/code 포함)로 던진다. */
  async function callProxy(mode, input) {
    if (!proxyReachable()) {
      const e = new Error('proxy unavailable');
      e.code = 'NO_SERVER';
      throw e;
    }
    const res = await timedFetch(
      PROXY_URL,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bodyOf(mode, input)) },
      PROXY_TIMEOUT_MS
    );
    let json = null;
    try {
      json = await res.json();
    } catch (e) {
      /* 정적 호스팅의 404 HTML 등 — json=null 로 처리 */
    }
    if (!res.ok || !json || json.ok !== true) {
      const e = new Error(`proxy HTTP ${res.status}`);
      e.status = res.status;
      e.code = (json && json.error) || (res.status === 404 || res.status === 405 ? 'NO_SERVER' : 'BAD_RESPONSE');
      throw e;
    }
    return json;
  }

  /** 2순위: 개인 키로 브라우저에서 Gemini 직접 호출 (키는 헤더로만 전송) */
  async function callDirect(mode, input, apiKey, now) {
    const res = await timedFetch(
      S.ENDPOINT,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(S.buildRequestBody(mode, input, TeumData.dateKey(now))),
      },
      DIRECT_TIMEOUT_MS
    );
    if (!res.ok) {
      const e = new Error(`HTTP ${res.status}`);
      e.status = res.status;
      throw e;
    }
    return S.interpretResponse(mode, await res.json());
  }

  /** 서버 → 개인 키 순으로 시도. 둘 다 실패하면 { error, via } 반환 (throw 하지 않음) */
  async function run(mode, input, apiKey, now, validate) {
    let proxyErr = null;
    try {
      return { data: validate(await callProxy(mode, input)), source: 'server' };
    } catch (e) {
      proxyErr = e;
    }
    const key = String(apiKey || '').trim();
    if (key) {
      try {
        return { data: validate(await callDirect(mode, input, key, now)), source: 'browser-key' };
      } catch (e) {
        return { error: e, via: 'key' };
      }
    }
    return { error: proxyErr, via: 'server' };
  }

  function friendlyReason(err) {
    if (err && err.name === 'AbortError') return '응답이 늦어져 ';
    const s = err && err.status;
    if (s === 400 || s === 401 || s === 403) return 'API 키를 확인해 주세요. ';
    if (s === 429) return '요청 한도를 초과했어요. ';
    if (s >= 500) return 'Gemini 서버가 불안정해요. ';
    if (err instanceof TypeError) return '네트워크에 연결할 수 없어요. ';
    return 'Gemini 응답을 처리하지 못했어요. ';
  }

  /** 서버 프록시 실패 중 사용자에게 알릴 만한 것만 (서버 미배포·키 미설정은 조용히 폴백) */
  function serverReason(err) {
    const s = err && err.status;
    if (s === 429) return '요청 한도를 초과했어요. ';
    if (s === 502 || s === 504) return 'AI 서버가 일시적으로 응답하지 못했어요. ';
    return '';
  }

  const noticeOf = (failure, fallbackLabel) => {
    const reason = failure.via === 'key' ? friendlyReason(failure.error) : serverReason(failure.error);
    return reason ? `${reason}${fallbackLabel}` : '';
  };

  /* ---------- 과제 쪼개기 ---------- */
  /**
   * @param {{topic:string, deadline?:string, place?:string, slots?:{gaps:number[], commute:number[]}}} input
   * @returns {Promise<{engine:'gemini'|'smart', source:'server'|'browser-key'|'smart', missions:Array, notice:string}>}
   */
  async function breakdown(input, apiKey, now = new Date()) {
    try {
      const r = await run('split', input, apiKey, now, (d) => {
        const missions = withKind(S.sanitizeMissions(d && d.missions));
        if (missions.length < 2) throw new Error('too few missions');
        return missions;
      });
      if (!r.error) return { engine: 'gemini', source: r.source, missions: r.data, notice: '' };
      return {
        engine: 'smart',
        source: 'smart',
        missions: TeumData.smartSplit(input, now),
        notice: noticeOf(r, '스마트 기본 엔진으로 대신 쪼갰어요.'),
      };
    } catch (e) {
      return { engine: 'smart', source: 'smart', missions: TeumData.smartSplit(input, now), notice: '' };
    }
  }

  /* ---------- 틈새 브리핑 코칭 ---------- */
  /**
   * @param {object} payload  TeumAIShared.normalizeBriefingInput 형태 (app.js에서 구성)
   * @param {string} apiKey   개인 키(없으면 '')
   * @param {{headline:string, advice:string}} fallback  스마트 엔진이 만든 문구 (실패 시 그대로 사용)
   * @returns {Promise<{engine:'gemini'|'smart', source:string, headline:string, advice:string, notice:string}>}
   */
  async function briefing(payload, apiKey, fallback, now = new Date()) {
    const smart = (notice) => ({
      engine: 'smart',
      source: 'smart',
      headline: (fallback && fallback.headline) || '',
      advice: (fallback && fallback.advice) || '',
      notice,
    });
    try {
      const r = await run('briefing', payload, apiKey, now, (d) => {
        const b = S.sanitizeBriefing(d);
        if (!b) throw new Error('bad briefing');
        return b;
      });
      if (!r.error) return { engine: 'gemini', source: r.source, headline: r.data.headline, advice: r.data.advice, notice: '' };
      return smart(noticeOf(r, '스마트 기본 분석으로 보여드려요.'));
    } catch (e) {
      return smart('');
    }
  }

  /* ---------- 연결 테스트 (설정 탭) ---------- */
  const PING_INPUT = {
    dayName: '월',
    energyMode: 'focus',
    commuteMode: 'transit',
    classCount: 1,
    blocks: [{ kind: 'gap', start: '12:00', end: '12:50', duration: 50, net: 50, place: 'desk', status: 'upcoming' }],
    tasks: [{ title: '연결 테스트', minutes: 15, place: 'any', energy: 'light', daysLeft: null }],
  };

  function describeServerError(err) {
    const code = err && err.code;
    if (code === 'NO_SERVER' || (err && (err.status === 404 || err.status === 405))) return '배포 서버(/api/gemini)를 찾지 못했어요. 로컬에서 실행 중이면 정상이에요.';
    if (code === 'NO_API_KEY') return '서버에 GEMINI_API_KEY 환경변수가 설정되지 않았어요.';
    if (code === 'RATE_LIMIT' || code === 'TOO_MANY_REQUESTS' || (err && err.status === 429)) return '요청 한도를 초과했어요. 잠시 후 다시 시도해 주세요.';
    if (code === 'UPSTREAM_REJECTED') return '서버의 Gemini 키 설정이 올바르지 않아요.';
    if (err && err.name === 'AbortError') return '서버 응답이 너무 늦어요.';
    if (err instanceof TypeError) return '서버에 연결할 수 없어요.';
    return '서버 AI가 응답하지 못했어요.';
  }

  /**
   * 두 경로를 각각 점검한다. 결과: { server:{ok,message}, key:{state:'none'|'ok'|'fail', message} }
   */
  async function testConnection(apiKey, now = new Date()) {
    const result = { server: { ok: false, message: '' }, key: { state: 'none', message: '저장된 키가 없어요.' } };
    try {
      const j = await callProxy('briefing', PING_INPUT);
      result.server = S.sanitizeBriefing(j) ? { ok: true, message: '연결됨' } : { ok: false, message: '서버 응답 형식이 올바르지 않아요.' };
    } catch (e) {
      result.server = { ok: false, message: describeServerError(e) };
    }
    const key = String(apiKey || '').trim();
    if (key) {
      try {
        await callDirect('briefing', PING_INPUT, key, now);
        result.key = { state: 'ok', message: '연결됨' };
      } catch (e) {
        result.key = { state: 'fail', message: friendlyReason(e).trim() };
      }
    }
    return result;
  }

  return { breakdown, briefing, testConnection, sanitize, MODEL: S.MODEL };
})();
