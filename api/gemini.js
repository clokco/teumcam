'use strict';

/**
 * POST /api/gemini — Vercel 서버리스 Gemini 프록시 (CommonJS, 내장 fetch, 외부 패키지 없음)
 *
 * 요청 바디(JSON)
 *   { mode: 'split',    topic, deadline, place, slots:{gaps:[분], commute:[분]} }
 *   { mode: 'briefing', dayName, isToday, nowTime, energyMode:'focus'|'light', commuteMode,
 *                       remoteOnCampus, bufferMin, classCount, blocks:[...], tasks:[...] }
 *
 * 성공(200): { ok:true, mode:'split', model, missions:[{title,minutes,place,energy,difficulty,tip}] }
 *            { ok:true, mode:'briefing', model, headline, advice }
 * 실패:      { ok:false, error:'CODE', message:'사람이 읽는 설명' } + 상태코드
 *   405 METHOD_NOT_ALLOWED · 400 BAD_REQUEST/INVALID_MODE/MISSING_TOPIC · 413 PAYLOAD_TOO_LARGE
 *   503 NO_API_KEY (GEMINI_API_KEY 미설정) · 429 RATE_LIMIT (Gemini 한도 초과) / TOO_MANY_REQUESTS (자체 제한)
 *   502 NETWORK_ERROR/UPSTREAM_ERROR/UPSTREAM_REJECTED/BAD_MODEL_RESPONSE/CONTENT_BLOCKED · 504 UPSTREAM_TIMEOUT
 * 프론트엔드는 ok:false 이거나 JSON이 아니면 다음 단계(개인 키 → 스마트 엔진)로 폴백한다.
 */
const shared = require('../aiShared.js');

// gemini-2.5-flash 종료(404) 대응: 서버 프록시만 공식 대체 모델로 호출 (브라우저 공유 모듈은 건드리지 않음)
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

const UPSTREAM_TIMEOUT_MS = 15000;
const MAX_BODY_BYTES = 20 * 1024;
const RATE_LIMIT = { windowMs: 60 * 1000, max: 20 }; // 인스턴스 단위 best-effort 제한 (남용 방지)
const hits = new Map();

/** 구버전(2.5) 전용 generationConfig 필드(thinkingConfig/thinkingBudget 등)를 제거한다. */
function scrubRequestBody(body) {
  if (!body || typeof body !== 'object') return body;
  const out = Object.assign({}, body);
  if (out.generationConfig && typeof out.generationConfig === 'object') {
    const gc = Object.assign({}, out.generationConfig);
    delete gc.thinkingConfig;
    delete gc.thinkingBudget;
    out.generationConfig = gc;
  }
  return out;
}

function send(res, status, body, headers) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  Object.keys(headers || {}).forEach((k) => res.setHeader(k, headers[k]));
  res.end(JSON.stringify(body));
}

const fail = (res, status, error, message, headers) => send(res, status, { ok: false, error, message }, headers);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function clientIp(req) {
  const fwd = req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function rateLimited(req, now) {
  const ip = clientIp(req);
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_LIMIT.windowMs);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 500) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < RATE_LIMIT.windowMs)) hits.delete(k);
  }
  return recent.length > RATE_LIMIT.max;
}

/** req.body(Vercel이 파싱)가 있으면 사용하고, 없으면 스트림에서 직접 읽는다. */
async function readJsonBody(req) {
  let body = req.body;
  if (body === undefined || body === null) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '요청이 너무 커요.');
      chunks.push(Buffer.from(chunk));
    }
    body = Buffer.concat(chunks).toString('utf8');
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    if (body.length > MAX_BODY_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '요청이 너무 커요.');
    try {
      body = JSON.parse(body);
    } catch (e) {
      throw new HttpError(400, 'BAD_REQUEST', '요청 본문이 올바른 JSON이 아니에요.');
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'BAD_REQUEST', '요청 본문이 올바르지 않아요.');
  if (JSON.stringify(body).length > MAX_BODY_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '요청이 너무 커요.');
  return body;
}

/** Gemini 호출. 실패는 모두 HttpError로 변환한다 (API 키는 어떤 메시지에도 넣지 않는다). */
async function callGemini(apiKey, requestBody) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    let resp;
    try {
      resp = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(scrubRequestBody(requestBody)),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw new HttpError(504, 'UPSTREAM_TIMEOUT', 'Gemini 응답이 너무 오래 걸려요.');
      throw new HttpError(502, 'NETWORK_ERROR', 'Gemini 서버에 연결하지 못했어요.');
    }
    if (!resp.ok) {
      if (resp.status === 429) throw new HttpError(429, 'RATE_LIMIT', 'Gemini 요청 한도를 초과했어요. 잠시 후 다시 시도해 주세요.');
      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        throw new HttpError(502, 'UPSTREAM_REJECTED', '서버에 설정된 Gemini API 키 또는 요청이 거부됐어요.');
      }
      throw new HttpError(502, 'UPSTREAM_ERROR', `Gemini 서버 오류(${resp.status})예요.`);
    }
    try {
      return await resp.json();
    } catch (e) {
      throw new HttpError(502, 'BAD_MODEL_RESPONSE', 'Gemini 응답을 읽지 못했어요.');
    }
  } finally {
    clearTimeout(timer);
  }
}

async function handler(req, res) {
  try {
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Allow', 'POST, OPTIONS');
      return res.end();
    }
    if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'POST 요청만 지원해요.', { Allow: 'POST, OPTIONS' });

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || !String(apiKey).trim()) return fail(res, 503, 'NO_API_KEY', '서버에 GEMINI_API_KEY 환경변수가 설정되어 있지 않아요.');

    if (rateLimited(req, Date.now())) {
      return fail(res, 429, 'TOO_MANY_REQUESTS', '요청이 너무 잦아요. 잠시 후 다시 시도해 주세요.', { 'Retry-After': '30' });
    }

    const body = await readJsonBody(req);
    const mode = body.mode;
    if (!shared.MODES.includes(mode)) throw new HttpError(400, 'INVALID_MODE', "mode는 'split' 또는 'briefing'이어야 해요.");

    let input;
    if (mode === 'split') {
      input = shared.normalizeSplitInput(body);
      if (!input.topic) throw new HttpError(400, 'MISSING_TOPIC', '과제명(topic)이 필요해요.');
    } else {
      input = shared.normalizeBriefingInput(body);
    }

    const todayKey = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); // KST 기준 날짜
    const data = await callGemini(String(apiKey).trim(), shared.buildRequestBody(mode, input, todayKey));

    let result;
    try {
      result = shared.interpretResponse(mode, data);
    } catch (e) {
      if (e && e.code === 'BLOCKED') throw new HttpError(502, 'CONTENT_BLOCKED', 'Gemini가 이 내용에는 응답하지 않았어요.');
      throw new HttpError(502, 'BAD_MODEL_RESPONSE', 'Gemini 응답을 해석하지 못했어요.');
    }
    return send(res, 200, Object.assign({ ok: true, mode, model: MODEL }, result));
  } catch (err) {
    if (err instanceof HttpError) return fail(res, err.status, err.code, err.message);
    return fail(res, 500, 'INTERNAL_ERROR', '서버 처리 중 문제가 생겼어요.');
  }
}

module.exports = handler;
module.exports._resetRateLimit = () => hits.clear();
