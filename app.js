'use strict';

/* =====================================================================
 * TeumCore — DOM에 의존하지 않는 순수 로직
 *   · 틈새 블록 자동 계산 (공강 / 통학)
 *   · 상황(남은 시간·장소·컨디션) 맞춤 미션 매칭
 *   · 주간 통계
 * ===================================================================== */
const TeumCore = (() => {
  const { HANDS_FREE_KINDS, TEMPLATES, DAY_NAMES, pad, daysUntil, dateKey, weekKeys, addDays } = TeumData;

  const MIN_GAP = 15; // 공강으로 인정하는 최소 길이(분)
  const MIN_COMMUTE = 10; // 통학 블록으로 인정하는 최소 길이(분)
  const MIN_REC = 10; // 추천 가능한 최소 길이(분)
  const WAIT_LIMIT = 30; // 이보다 짧은 공강은 '대기 중'

  const toMin = (hhmm) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
    if (!m) return NaN;
    const h = +m[1];
    const mi = +m[2];
    if (h > 23 || mi > 59) return NaN;
    return h * 60 + mi;
  };
  const fmtTime = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
  const fmtDur = (min) => {
    const m = Math.max(0, Math.round(min));
    const h = Math.floor(m / 60);
    const r = m % 60;
    if (h && r) return `${h}시간 ${r}분`;
    if (h) return `${h}시간`;
    return `${r}분`;
  };

  const commutePlace = (mode) => (mode === 'car' ? 'drive' : mode === 'walk' ? 'walk' : 'transit');

  /**
   * 요일별 타임라인 계산.
   * - 잘못된 수업(종료<=시작)은 무시
   * - 겹치는 수업은 '가장 늦은 종료 시각'을 기준으로 처리해 음수·중복 공강이 생기지 않음
   * - 통학은 '대면 일정'(대면강의·교내 근로·소그룹) 기준으로만 배치한다.
   *   원격강의는 집에서 듣는 것으로 보고, 첫 대면 일정 직전 등교 / 마지막 대면 일정 직후 하교.
   *   (commute.remoteOnCampus가 true면 원격강의도 대면으로 취급)
   * - 대면 일정이 하나도 없는 날은 통학 블록을 만들지 않는다.
   * - 통학 시간이 원격강의와 겹치면(이동 중 수강) 그 시간은 '가용 시간(net)'에서 뺀다.
   * - 공강이 통학 블록과 겹치면 통학 구간을 잘라내고, 캠퍼스 밖 구간의 공강은 place='home'(집)으로 표시한다.
   * - 모든 블록은 duration(전체 길이)과 net(실제 쓸 수 있는 길이)을 가진다. totalFree 등 합계는 net 기준.
   */
  function buildTimeline(day, classes, commute) {
    const list = classes
      .filter((c) => c && c.day === day)
      .map((c) => ({ id: c.id, ...TeumData.classMeta(c), start: toMin(c.start), end: toMin(c.end) }))
      .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
      .sort((a, b) => a.start - b.start || a.end - b.end);

    const result = {
      day, items: [], blocks: [], totalFree: 0, commuteFree: 0, gapFree: 0, hasClasses: list.length > 0,
      noCommute: false, remoteAtHome: false, firstOnsite: null, lastOnsite: null,
    };
    if (!list.length) return result;

    const cm = commute || {};
    const toSchool = Math.min(180, Math.max(0, Math.round(Number(cm.toSchool) || 0)));
    const fromSchool = Math.min(180, Math.max(0, Math.round(Number(cm.fromSchool) || 0)));
    const place = commutePlace(cm.mode);
    const atHome = (c) => !cm.remoteOnCampus && c.type === 'lecture' && c.delivery === 'remote';
    const onsite = list.filter((c) => !atHome(c));
    result.remoteAtHome = list.some(atHome);

    // ① 수업 항목 + 수업 사이 원시 공강 구간
    let maxEnd = list[0].start;
    const rawGaps = [];
    const classItems = list.map((c, idx) => {
      let overlap = false;
      if (idx > 0) {
        const gap = c.start - maxEnd;
        if (gap >= MIN_GAP) rawGaps.push([maxEnd, c.start]);
        else if (gap < 0) overlap = true;
      }
      maxEnd = Math.max(maxEnd, c.end);
      return { type: 'class', name: c.name, ctype: c.type, delivery: c.delivery, start: c.start, end: c.end, overlap, classId: c.id, home: atHome(c) };
    });

    // ② 대면 일정 기준 통학 블록
    const commuteBlocks = [];
    let firstOn = null;
    let lastOn = null;
    if (onsite.length) {
      firstOn = onsite[0].start;
      lastOn = Math.max(...onsite.map((c) => c.end));
      result.firstOnsite = firstOn;
      result.lastOnsite = lastOn;
      const goStart = Math.max(0, firstOn - toSchool);
      if (firstOn - goStart >= MIN_COMMUTE) commuteBlocks.push({ type: 'commute', dir: 'to', start: goStart, end: firstOn, place });
      const homeEnd = Math.min(1440, lastOn + fromSchool);
      if (homeEnd - lastOn >= MIN_COMMUTE) commuteBlocks.push({ type: 'commute', dir: 'from', start: lastOn, end: homeEnd, place });
    } else {
      result.noCommute = true; // 원격강의만 있는 날 → 통학 없음
    }

    // 통학 시간 중 다른 수업(=이동 중 수강하는 원격강의)과 겹치는 구간
    commuteBlocks.forEach((b) => {
      const hits = list
        .filter((c) => c.start < b.end && c.end > b.start)
        .map((c) => ({ start: Math.max(b.start, c.start), end: Math.min(b.end, c.end), name: c.name }))
        .sort((x, y) => x.start - y.start);
      const merged = [];
      hits.forEach((h) => {
        const last = merged[merged.length - 1];
        if (last && h.start <= last.end) {
          last.end = Math.max(last.end, h.end);
          if (!last.names.includes(h.name)) last.names.push(h.name);
        } else merged.push({ start: h.start, end: h.end, names: [h.name] });
      });
      b.busy = merged;
      b.busyMin = merged.reduce((a, m) => a + (m.end - m.start), 0);
    });

    // ③ 공강: 통학 구간을 잘라내고 15분 미만 조각은 버린다
    let pieces = rawGaps;
    commuteBlocks.forEach((b) => {
      pieces = pieces.flatMap(([a, z]) => {
        if (b.end <= a || b.start >= z) return [[a, z]];
        const out = [];
        if (b.start > a) out.push([a, b.start]);
        if (b.end < z) out.push([b.end, z]);
        return out;
      });
    });
    const gapBlocks = pieces
      .filter(([a, z]) => z - a >= MIN_GAP)
      .map(([a, z]) => {
        const home = firstOn === null || z <= firstOn || a >= lastOn; // 캠퍼스에 있는 시간대 밖 = 집
        return { type: 'gap', start: a, end: z, place: home ? 'home' : z - a >= WAIT_LIMIT ? 'desk' : 'wait' };
      });

    // ④ 시간순 정렬 + 합계(net 기준)
    result.items = [...classItems, ...commuteBlocks, ...gapBlocks].sort((a, b) => a.start - b.start || a.end - b.end);
    result.items.forEach((it, i) => {
      it.id = `b${i}`;
      it.duration = it.end - it.start;
      if (it.type !== 'class') {
        it.busy = it.busy || [];
        it.busyMin = it.busyMin || 0;
        it.net = it.duration - it.busyMin;
      }
    });
    result.blocks = result.items.filter((i) => i.type !== 'class');
    result.blocks.forEach((b) => {
      result.totalFree += b.net;
      if (b.type === 'commute') result.commuteFree += b.net;
      else result.gapFree += b.net;
    });
    return result;
  }

  /** 두 구간의 겹치는 길이(분) */
  const overlapLen = (a1, a2, b1, b2) => Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
  /** [from, end] 중 busy 구간(원격강의 수강 등)을 뺀 쓸 수 있는 시간 */
  const freeBetween = (block, from) =>
    Math.max(0, block.end - from - (block.busy || []).reduce((a, m) => a + overlapLen(from, block.end, m.start, m.end), 0));

  const LUNCH_START = 11 * 60 + 30; // 점심 시간대 11:30 ~ 14:30
  const LUNCH_END = 14 * 60 + 30;
  const LUNCH_MIN_GAP = 50; // 이 길이 이상의 공강에만 점심 버퍼를 제안
  const LUNCH_MIN_OVERLAP = 30; // 점심 시간대와 최소 30분은 겹쳐야 '점심 공강'
  const bufferOf = (state) => {
    const n = Math.round(Number(state && state.settings && state.settings.bufferMin));
    return Number.isFinite(n) ? Math.min(90, Math.max(10, n)) : TeumData.DEFAULT_BUFFER;
  };

  /* ---------- 상황 맞춤 매칭 ---------- */
  function candidatesFrom(tasks) {
    const list = [];
    (tasks || []).forEach((t) => {
      if (t.done) return;
      list.push({
        key: `task:${t.id}`,
        source: 'task',
        ref: t.id,
        title: t.title,
        minutes: t.minutes,
        place: t.place,
        energy: t.energy,
        kind: t.kind || TeumData.inferKind(t.title),
        due: t.due || '',
      });
    });
    TEMPLATES.forEach((t) => {
      list.push({ key: `template:${t.id}`, source: 'template', ref: t.id, title: t.title, minutes: t.minutes, place: t.place, energy: t.energy, kind: t.kind, due: '' });
    });
    return list;
  }

  const isMoving = (place) => place === 'transit' || place === 'drive' || place === 'walk';

  /**
   * 하드 규칙: 시간 초과 / 이동 중 책상 업무 / 운전·도보 중 눈·손 사용 제외.
   * 가벼운 모드에서 45분 이상 집중 '템플릿'은 제외한다(내 할 일은 모드가 달라도 후순위로 허용).
   */
  function isEligible(c, block, avail, mode) {
    if (c.minutes > avail) return false;
    if (isMoving(block.place) && c.place === 'desk') return false;
    if ((block.place === 'drive' || block.place === 'walk') && !HANDS_FREE_KINDS.includes(c.kind)) return false;
    if (mode === 'light' && c.source === 'template' && c.energy === 'focus' && c.minutes >= 45) return false;
    return true;
  }

  /**
   * 노출 우선순위
   *  1순위 내 할 일 · 현재 모드와 에너지 일치
   *  2순위 내 할 일 · 모드가 달라도 (템플릿보다 우선)
   *  3순위 추천 템플릿 (내 할 일이 부족할 때만)
   * 시간·장소·안전 조건은 isEligible()에서 먼저 걸러진다.
   */
  function tierOf(c, mode) {
    if (c.source === 'template') return 3;
    return c.energy === (mode === 'light' ? 'light' : 'focus') ? 1 : 2;
  }

  function scoreOf(c, block, avail, mode, now) {
    let s = (c.minutes / avail) * 30; // 남은 시간을 알뜰하게 채울수록 가산
    if (block.place === 'desk' || block.place === 'home') s += c.place === 'desk' ? 25 : c.place === 'any' ? 10 : 0;
    else if (block.place === 'wait') s += c.place === 'any' ? 20 : 10;
    else s += c.place === 'transit' ? 25 : 10; // 이동 중

    if (mode === 'light') {
      s += c.energy === 'light' ? 30 : -25;
      if (c.minutes <= 20) s += 10;
    } else {
      s += c.energy === 'focus' ? 25 : 5;
    }
    if (c.due) {
      const left = daysUntil(c.due, now);
      if (left !== null) s += left <= 1 ? 25 : left <= 3 ? 15 : left <= 7 ? 5 : 0;
    }
    if (block.place === 'drive' && c.kind === 'audio') s += 8;
    return s; // 내 할 일 vs 템플릿 우선순위는 tierOf()가 결정
  }

  function reasonOf(c, block, avail, mode, now) {
    if (block.place === 'drive' || block.place === 'walk') return '이동 중에도 안전한 음성·휴식 미션';
    if (c.due) {
      const left = daysUntil(c.due, now);
      if (left !== null && left <= 2) return left <= 0 ? '오늘 마감' : `D-${left} 마감 임박`;
    }
    if (mode === 'light' && c.energy === 'light') return '지친 날에도 부담 없는 가벼운 미션';
    if (c.minutes / avail >= 0.7) return `${avail}분 틈새에 딱 맞아요`;
    if ((block.place === 'desk' || block.place === 'home') && c.place === 'desk') return '책상에서 하기 좋아요';
    if (isMoving(block.place) && c.place === 'transit') return '이동 중 스마트폰으로 가능';
    return '';
  }

  /** limit: 돌려줄 개수 (기본 2). 앞쪽 순위는 limit과 무관하게 동일 → '다른 추천' 교체용 후보 풀로도 사용 */
  function recommend(block, avail, tasks, mode, used = new Set(), now = new Date(), limit = 2) {
    if (avail < MIN_REC) return [];
    const all = candidatesFrom(tasks)
      .filter((c) => isEligible(c, block, avail, mode))
      .map((c) => ({ c, s: scoreOf(c, block, avail, mode, now), tier: tierOf(c, mode) }));

    const picks = [];
    // 같은 순위 안에서는 점수순, 같은 종류만 몰리지 않게 약간 감점
    const pickFrom = (list) => {
      const pool = list.slice();
      while (picks.length < limit && pool.length) {
        pool.forEach((x) => {
          x.adj = x.s - (picks.some((p) => p.kind === x.c.kind) ? 8 : 0);
        });
        pool.sort((a, b) => b.adj - a.adj || a.c.minutes - b.c.minutes || a.c.title.localeCompare(b.c.title));
        const x = pool.shift();
        picks.push({ ...x.c, tier: x.tier });
      }
    };
    // 오늘 다른 틈새에 이미 쓴 항목은 뒤로 미루되, 템플릿보다 먼저 재사용하지는 않는다
    [1, 2, 3].forEach((t) => pickFrom(all.filter((x) => x.tier === t && !used.has(x.c.key))));
    [1, 2, 3].forEach((t) => pickFrom(all.filter((x) => x.tier === t && used.has(x.c.key))));
    return picks.map((c) => ({ ...c, reason: reasonOf(c, block, avail, mode, now) }));
  }

  /**
   * 하루 계획: 타임라인 + 상태(지남/진행 중/예정) + 블록별 추천 Top 2
   * @param nowMin 오늘이면 현재 시각(분), 다른 날 미리보기면 null
   */
  /**
   * @param opts.dateStr 이 요일이 가리키는 날짜(YYYY-MM-DD). '하루짜리 휴식' 토글과 '다른 추천' 교체 기록의 키로 쓴다.
   * @param opts.swaps   { '날짜|시작-종료': [슬롯0 후보key, 슬롯1 후보key] } 사용자가 '다른 추천'으로 고른 항목
   *
   * 공강 블록에는 사용자 토글이 반영된다 (state.gapPrefs)
   *   · 식사·이동 버퍼: 가용 시간(avail/net)에서 bufferMin 차감 → 추천·합계·브리핑이 모두 이 값을 기준으로 재계산
   *   · 휴식: 할 일 추천 없이 '재충전 휴식'으로 전환, 확보된 틈새시간 합계에서도 제외
   */
  function planDay(state, day, nowMin, now = new Date(), opts = {}) {
    const tl = buildTimeline(day, state.classes, state.commute);
    const used = new Set();
    const mode = state.settings.mode;
    const buffer = bufferOf(state);
    const prefs = state.gapPrefs || {};
    const swaps = opts.swaps || {};
    const dateStr = opts.dateStr || '';
    tl.rawFree = tl.totalFree;
    tl.bufferMin = buffer;
    tl.items.forEach((it) => {
      it.status = nowMin == null ? 'upcoming' : it.end <= nowMin ? 'past' : it.start <= nowMin ? 'now' : 'upcoming';
      if (it.type === 'class') return;

      const isGap = it.type === 'gap';
      it.prefKey = `d${day}:${it.start}-${it.end}`;
      const p = isGap ? prefs[it.prefKey] || {} : {};
      it.rest = isGap && !!p.rest && (!dateStr || p.rest === dateStr);
      it.bufferOn = isGap && !!p.buffer && !it.rest;
      it.bufferMin = buffer;
      it.bufferApplied = it.bufferOn ? Math.min(buffer, it.duration) : 0;
      it.canBuffer = isGap && !it.rest && (it.duration >= buffer + MIN_REC || !!p.buffer);
      it.lunchHint = isGap && !it.rest && !it.bufferOn && it.canBuffer && it.duration >= LUNCH_MIN_GAP
        && overlapLen(it.start, it.end, LUNCH_START, LUNCH_END) >= LUNCH_MIN_OVERLAP;
      it.net = it.rest ? 0 : it.duration - it.busyMin - it.bufferApplied;

      const from = it.status === 'now' ? nowMin : it.start;
      it.avail = it.rest ? freeBetween(it, from) : Math.max(0, freeBetween(it, from) - it.bufferApplied);
      it.pool = [];
      it.recs = [];
      it.swapKey = `${dateStr || `d${day}`}|${it.start}-${it.end}`;
      if (it.status === 'past' || it.rest) return;

      // 후보 풀(순위순)에서 '다른 추천'으로 고른 항목은 그 자리에, 나머지는 순위대로 채운다
      it.pool = recommend(it, it.avail, state.tasks, mode, used, now, 12);
      const chosen = swaps[it.swapKey] || [];
      const shown = [];
      [0, 1].forEach((i) => {
        const hit = chosen[i] && it.pool.find((x) => x.key === chosen[i]);
        if (hit && !shown.some((s) => s && s.key === hit.key)) shown[i] = hit;
      });
      let cursor = 0;
      [0, 1].forEach((i) => {
        if (shown[i]) return;
        while (cursor < it.pool.length && shown.some((s) => s && s.key === it.pool[cursor].key)) cursor += 1;
        if (cursor < it.pool.length) shown[i] = it.pool[cursor++];
      });
      it.recs = shown.filter(Boolean);
      it.recs.forEach((r) => used.add(r.key));
    });

    // 합계는 실제 가용 시간(net) 기준: 식사·이동 버퍼, 휴식, 이동 중 수강 시간은 제외
    tl.totalFree = 0;
    tl.commuteFree = 0;
    tl.gapFree = 0;
    tl.bufferTotal = 0;
    tl.restTotal = 0;
    tl.blocks.forEach((b) => {
      tl.totalFree += b.net;
      if (b.type === 'commute') tl.commuteFree += b.net;
      else tl.gapFree += b.net;
      tl.bufferTotal += b.bufferApplied || 0;
      if (b.rest) tl.restTotal += b.duration;
    });
    return tl;
  }

  /**
   * '돌발 틈새'(휴강·대기): 시간표와 무관하게 지금 N분, 이 장소에서 할 만한 일을 순위순으로 돌려준다.
   * @param place 'transit' | 'desk' | 'walk' | 'drive'
   */
  function recommendFlash(state, minutes, place, now = new Date(), limit = 8) {
    const block = { type: 'gap', place, start: 0, end: minutes, duration: minutes, net: minutes };
    return recommend(block, minutes, state.tasks, state.settings.mode, new Set(), now, limit);
  }

  /* ---------- 통계 ---------- */
  function weekStats(logs, now = new Date()) {
    const keys = weekKeys(now);
    const lastKeys = weekKeys(addDays(now, -7));
    const mins = keys.map(() => 0);
    let commute = 0;
    let gap = 0;
    let count = 0;
    let lastWeek = 0;
    logs.forEach((l) => {
      const i = keys.indexOf(l.date);
      if (i >= 0) {
        mins[i] += l.minutes;
        count += 1;
        if (l.blockType === 'commute') commute += l.minutes;
        else gap += l.minutes;
      } else if (lastKeys.includes(l.date)) {
        lastWeek += l.minutes;
      }
    });
    const total = mins.reduce((a, b) => a + b, 0);
    const todayMin = logs.filter((l) => l.date === dateKey(now)).reduce((a, l) => a + l.minutes, 0);
    const todayCount = logs.filter((l) => l.date === dateKey(now)).length;
    return { mins, total, commute, gap, count, lastWeek, todayMin, todayCount };
  }

  /** 요일 칩 하단 문구: 수업 수와 근로·동아리 등 기타 일정을 구분 (예: '3강·2일정', '근로 1') */
  function summarizeDay(day, classes) {
    let lec = 0;
    let work = 0;
    let act = 0;
    classes.filter((c) => c.day === day).forEach((c) => {
      const t = TeumData.classMeta(c).type;
      if (t === 'work') work += 1;
      else if (t === 'activity') act += 1;
      else lec += 1;
    });
    const other = work + act;
    let label = '';
    if (lec && other) label = `${lec}강·${other}일정`;
    else if (lec) label = `${lec}강`;
    else if (work && act) label = `일정 ${other}`;
    else if (work) label = `근로 ${work}`;
    else if (act) label = `동아리 ${act}`;
    return { lec, work, act, label };
  }

  /**
   * 'AI 틈새 브리핑' 한 줄 요약 (규칙 기반). 선택한 요일의 공강 패턴을 말로 풀어 준다.
   * @param plan planDay() 또는 buildTimeline() 결과
   * @param ctx {dayName, mode, commuteMode}
   */
  function briefing(plan, ctx) {
    const D = `${ctx.dayName}요일`;
    if (!plan.hasClasses) return { text: `${D}은 등록된 일정이 없어요. 시간표를 입력하면 틈새 패턴을 요약해 드려요.`, chips: [] };
    // 실제 가용 시간(net) 기준: 식사·이동 버퍼를 뺀 공강, 휴식으로 돌린 공강은 제외
    const netOf = (i) => (i.net != null ? i.net : i.duration);
    const allGaps = plan.items.filter((i) => i.type === 'gap');
    const restGaps = allGaps.filter((g) => g.rest);
    const bufferTotal = allGaps.reduce((a, g) => a + (g.bufferApplied || 0), 0);
    const gaps = allGaps.filter((g) => !g.rest && netOf(g) >= MIN_REC).map((g) => ({ ...g, duration: netOf(g) }));
    const commuteMin = plan.items.filter((i) => i.type === 'commute').reduce((a, b) => a + netOf(b), 0);
    const gapMin = gaps.reduce((a, b) => a + b.duration, 0);
    const tod = (g) => (g.start < 690 ? '오전' : g.start < 840 ? '점심 무렵' : '오후'); // 11:30 / 14:00 기준
    const handsFree = ctx.commuteMode === 'car' || ctx.commuteMode === 'walk';
    const light = ctx.mode === 'light';
    const chips = [];
    if (gaps.length) chips.push(`공강 ${gaps.length}회 · ${fmtDur(gapMin)}`);
    if (commuteMin) chips.push(`통학 ${fmtDur(commuteMin)}`);
    if (bufferTotal) chips.push(`🍽️ 식사·이동 -${fmtDur(bufferTotal)}`);
    if (restGaps.length) chips.push(`☕ 휴식 ${restGaps.length}회`);

    const moveTip = handsFree ? '이동 중엔 음성 복습·휴식을 추천해요.' : light ? '이동 중엔 가벼운 복습을 추천해요.' : '이동 중엔 모바일로 가능한 짧은 복습을 추천해요.';
    let text;
    if (!gaps.length && allGaps.length) {
      // 공강이 있지만 전부 식사·이동 / 휴식으로 쓰기로 한 경우
      text = `${D}은 공강을 식사·휴식에 쓰기로 해서 ${commuteMin ? `통학 ${fmtDur(commuteMin)}이 남은 틈새예요. ${moveTip}` : '추가 틈새 없이 여유롭게 보낼 수 있어요.'}`;
    } else if (!gaps.length && !commuteMin) {
      text = `${D}은 원격강의 위주라 통학 없이 이어져요. 공강도 없으니 수업 사이 쉬는 시간에 가볍게 숨을 돌려요.`;
    } else if (!gaps.length) {
      text = `${D}은 공강 없이 알차게 이어져요. 통학 ${fmtDur(commuteMin)}이 유일한 틈새예요. ${moveTip}`;
    } else {
      const durs = gaps.map((g) => g.duration);
      const unit = (d) => (d < 30 ? '대기 틈새' : '공강');
      let head;
      if (gaps.length === 1) head = `${D}은 ${durs[0]}분 ${durs[0] < 30 ? '대기 틈새가' : '공강이'} 1번 있어요.`;
      else if (durs.every((d) => d === durs[0])) head = `${D}은 ${durs[0]}분 ${unit(durs[0])}${durs[0] < 30 ? '가' : '이'} ${gaps.length}번 있어요.`;
      else head = `${D}은 공강이 ${gaps.length}번 있어요 (${durs.join('분·')}분).`;

      let tip;
      const longest = Math.max(...durs);
      if (light) {
        tip = '가벼운 모드라 복습·정리·휴식 위주로 채워 보세요.';
      } else if (gaps.length === 1) {
        tip = longest >= 90 ? '긴 공강이니 집중 과제 1개를 끝내고, 남는 시간엔 가벼운 복습을 해 보세요.' : longest >= 45 ? '집중 과제 1개를 끝내기 좋은 길이예요.' : '짧으니 가벼운 복습이나 정리로 채워 보세요.';
      } else if (longest < 45) {
        tip = '공강이 짧으니 가벼운 복습 위주로 채워 보세요.';
      } else if (gaps.length === 2) {
        const fi = durs[0] >= durs[1] ? 0 : 1; // 더 긴 공강(동률이면 먼저 오는 공강)에 집중 과제
        const names = tod(gaps[0]) !== tod(gaps[1]) ? [tod(gaps[0]), tod(gaps[1])] : ['첫 번째', '두 번째'];
        tip = fi === 0
          ? `${names[0]} 공강엔 집중 과제 1개를 끝내고, ${names[1]} 공강엔 가벼운 복습을 추천해요.`
          : `${names[0]} 공강엔 가벼운 복습으로 워밍업하고, ${names[1]} 공강엔 집중 과제 1개를 끝내 보세요.`;
      } else {
        const big = gaps[durs.indexOf(longest)];
        tip = `가장 긴 공강(${tod(big)})엔 집중 과제를, 나머지는 가벼운 복습에 쓰세요.`;
      }
      const notes = [
        bufferTotal ? `식사·이동 ${fmtDur(bufferTotal)}을 뺀 실제 가용 시간 기준이에요.` : '',
        restGaps.length ? `휴식으로 정한 공강 ${restGaps.length}번은 제외했어요.` : '',
      ].filter(Boolean).join(' ');
      text = `${head} ${tip}${handsFree ? ' 이동 중엔 음성 복습만 추천해요.' : ''}${notes ? ` ${notes}` : ''}`;
    }
    return { text, chips };
  }

  /**
   * 기본 선택 요일: 평일이면 오늘, 주말이면 공강 블록이 가장 잘 드러나는 평일(공강 개수 → 공강 총량 순).
   * 샘플 시간표에서는 화요일(공강 2개 · 140분)이 선택된다.
   */
  function pickDefaultDay(state, now = new Date()) {
    const dow = now.getDay();
    if (dow >= 1 && dow <= 5) return dow;
    let best = null;
    [1, 2, 3, 4, 5].forEach((d) => {
      const tl = buildTimeline(d, state.classes, state.commute);
      if (!tl.hasClasses) return;
      const gaps = tl.items.filter((i) => i.type === 'gap');
      const score = gaps.length * 1000 + gaps.reduce((a, g) => a + g.duration, 0);
      if (!best || score > best.score) best = { d, score };
    });
    return best ? best.d : dow;
  }

  return { MIN_GAP, MIN_COMMUTE, MIN_REC, LUNCH_START, LUNCH_END, toMin, fmtTime, fmtDur, buildTimeline, recommend, recommendFlash, planDay, bufferOf, weekStats, commutePlace, pickDefaultDay, summarizeDay, briefing, DAY_NAMES };
})();

/* =====================================================================
 * UI 컨트롤러
 * ===================================================================== */
(() => {
  const { PLACE_LABEL, ENERGY_LABEL, COMMUTE_LABEL, KIND_LABEL, DAY_NAMES, dateKey, uid } = TeumData;
  const { fmtTime, fmtDur, toMin } = TeumCore;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  /** 모든 사용자 입력은 화면에 넣기 전에 반드시 이스케이프 */
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);

  const ICONS = {
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    nav: '<polygon points="3 11 22 2 13 21 11 13 3 11"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
    spark: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    bus: '<rect x="4" y="3" width="16" height="14" rx="2"/><line x1="4" y1="11" x2="20" y2="11"/><line x1="7" y1="17" x2="7" y2="20"/><line x1="17" y1="17" x2="17" y2="20"/>',
    car: '<path d="M3 13l2-6h14l2 6v5H3z"/><circle cx="7.5" cy="17.5" r="1.5"/><circle cx="16.5" cy="17.5" r="1.5"/>',
    walk: '<circle cx="13" cy="4" r="2"/><path d="M10 21l2-7-3-3 2-4 4 3 3 1"/><path d="M8 12l-2 3"/>',
    home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v11h14V10"/>',
    swap: '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
    cloud: '<path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>',
    alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  };
  const icon = (name, size = 16) =>
    `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`;

  const PLACE_FULL = { transit: '대중교통 이동 중', drive: '운전 중', walk: '도보 이동 중', desk: '캠퍼스 책상', wait: '대기 중', home: '집 (원격수강 시간대)' };
  const PLACE_ICON = { transit: icon('bus', 13), drive: icon('car', 13), walk: icon('walk', 13), desk: icon('book', 13), wait: icon('clock', 13), home: icon('home', 13) };
  /** 돌발 틈새에서 고를 수 있는 '현재 장소' */
  const FLASH_PLACES = [['transit', '대중교통'], ['desk', '캠퍼스 책상'], ['walk', '걷는 중'], ['drive', '운전 중']];
  const FLASH_MINUTES = [15, 30, 45];
  const REST_MESSAGE = '눈을 감고 10분만 쉬어도 다음 수업 집중력이 올라가요';
  const CLASS_TAG = {
    onsite: ['대면강의', 'ctag-onsite'],
    remote: ['원격강의', 'ctag-remote'],
    work: ['교내근로', 'ctag-work'],
    activity: ['소그룹·동아리', 'ctag-activity'],
  };
  const classKey = (type, delivery) => (type === 'lecture' ? (delivery === 'remote' ? 'remote' : 'onsite') : type);
  const classTag = (key) => `<span class="tag ctag ${CLASS_TAG[key][1]}">${CLASS_TAG[key][0]}</span>`;
  const CHEER = [
    '숏폼 대신 해냈어요! 틈새시간을 되찾았어요.',
    '작은 15분이 쌓여 큰 차이를 만들어요.',
    '멋져요! 오늘의 틈새를 알차게 썼어요.',
    '버려질 뻔한 시간을 내 것으로 만들었어요.',
  ];

  let state = TeumData.emptyState();
  const ui = {
    tab: 'dashboard',
    viewDay: null, // null이면 자동(오늘 / 주말이면 다음 수업일)
    taskFilter: { place: 'all', energy: 'all' },
    preview: null,
    aiLoading: false,
    aiToken: 0,
    dash: null, // 마지막으로 그린 대시보드 컨텍스트 { plan, day, isToday, now, nowMin }
    coach: null, // AI 맞춤 코칭 결과 { sig, engine, source, headline, advice, notice }
    coachBusy: '', // 코칭 요청 중인 화면 서명(sig)
    coachToken: 0,
    authOpen: false,
    auth: { mode: 'signin', busy: false, lastFocus: null }, // 로그인 모달 상태
    recs: {},
    swaps: {}, // '다른 추천'으로 교체한 항목: { '날짜|시작-종료': [후보key, 후보key] }
    flash: null, // 돌발 틈새 상태: { minutes, place, pickKey, lastFocus }
    picker: null, // '다른 추천' 선택 목록 상태
    timer: null,
    lastFocus: null,
  };
  const TABS = ['dashboard', 'tasks', 'schedule', 'report'];

  /* ---------- 공통 ---------- */
  function toast(message, type = 'info') {
    const box = $('#toasts');
    if (!box) return;
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.textContent = message;
    box.appendChild(el);
    setTimeout(() => {
      el.classList.add('toast-out');
      setTimeout(() => el.remove(), 300);
    }, 3400);
  }

  async function commit(message) {
    try {
      await TeumStorage.save(state);
    } catch (e) {
      toast('저장에 실패했어요. 브라우저 저장 공간을 확인해 주세요.', 'error');
    }
    renderAll();
    if (message) toast(message, 'success');
  }

  const todayDow = (now = new Date()) => now.getDay();
  const mondayIndex = (now = new Date()) => (now.getDay() + 6) % 7;

  function getViewDay(now = new Date()) {
    return ui.viewDay !== null ? ui.viewDay : TeumCore.pickDefaultDay(state, now);
  }

  /** 요일 → 날짜: 오늘이면 오늘, 아니면 오늘 이후 처음 오는 그 요일 (하루짜리 휴식·교체 기록의 키) */
  function dateForDay(day, now = new Date()) {
    return TeumData.addDays(now, (day - now.getDay() + 7) % 7);
  }

  /* ---------- 렌더: 헤더 ---------- */
  function renderHeader() {
    const now = new Date();
    $('#header-date').textContent = `${now.getFullYear()}년 ${now.getMonth() + 1}월 ${now.getDate()}일 ${DAY_NAMES[now.getDay()]}요일`;
    const light = state.settings.mode === 'light';
    document.body.classList.toggle('mode-light', light);
    const sw = $('#mode-toggle');
    sw.setAttribute('aria-checked', String(light));
    $('#mode-label').textContent = light ? '가벼운 모드' : '집중 모드';
    sw.title = light ? '가벼운 모드(지친 날) 켜짐 · 누르면 집중 모드' : '집중 모드 · 누르면 가벼운 모드(지친 날)';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', light ? '#F59F00' : '#3B5BDB');
  }

  /* ---------- 렌더: 대시보드 ---------- */
  function blockTitle(b) {
    const label = b.type === 'gap' ? '공강' : b.dir === 'to' ? '등교 통학' : '하교 통학';
    return `${fmtTime(b.start)}~${fmtTime(b.end)} · ${b.duration}분 ${label}`;
  }

  /** 이 블록에서 '다른 추천'으로 바꿔 볼 후보가 남아 있는지 */
  const canSwap = (block) => !!block && Array.isArray(block.pool) && block.pool.length > block.recs.length;

  function recRow(rec, key, swappable) {
    const tpl = rec.source === 'template' ? '<span class="tag tag-tpl">추천 템플릿</span>' : '<span class="tag tag-mine">내 할 일</span>';
    const swap = swappable
      ? `<button type="button" class="icon-btn icon-btn-swap" data-action="swap-rec" data-rec="${esc(key)}" aria-label="다른 추천 목록에서 고르기: ${esc(rec.title)}" title="다른 추천">${icon('swap', 16)}</button>`
      : '';
    return `<li class="rec">
      <div class="rec-main">
        <div class="rec-title">${esc(rec.title)} ${tpl}</div>
        <div class="rec-meta">${icon('clock', 13)} ${rec.minutes}분 · ${esc(PLACE_LABEL[rec.place])} · ${esc(ENERGY_LABEL[rec.energy])}${rec.reason ? ` · <span class="rec-reason">${esc(rec.reason)}</span>` : ''}</div>
      </div>
      <div class="rec-actions">
        ${swap}
        <button type="button" class="btn btn-start" data-action="start-rec" data-rec="${esc(key)}">${icon('play', 13)} 바로 시작</button>
      </div>
    </li>`;
  }

  /** 지나간 항목에 붙는 '종료됨' 배지 */
  const endedBadge = '<span class="badge badge-ended">종료됨</span>';

  function renderTimelineItem(it, dateStr) {
    const stateCls = it.status === 'past' ? ' is-past' : it.status === 'now' ? ' is-now' : '';
    if (it.type === 'class') {
      const key = classKey(it.ctype, it.delivery);
      const nowWord = it.ctype === 'work' ? '근무 중' : it.ctype === 'activity' ? '활동 중' : '수업 중';
      return `<li class="tl-item tl-class tl-c-${key}${stateCls}">
        <div class="tl-time"><span>${fmtTime(it.start)}</span><span>${fmtTime(it.end)}</span></div>
        <div class="tl-card">
          <div class="tl-name">${esc(it.name)}${it.status === 'now' ? ` <span class="badge badge-now">${nowWord}</span>` : ''}${it.status === 'past' ? ` ${endedBadge}` : ''}${it.overlap ? ` <span class="badge badge-warn">${icon('alert', 12)} 시간 겹침</span>` : ''}</div>
          <div class="tl-sub">${classTag(key)}<span>${fmtDur(it.duration)}</span>${it.home ? '<span class="tag tag-home">집에서 수강</span>' : ''}</div>
        </div>
      </li>`;
    }
    const isCommute = it.type === 'commute';
    const isGap = it.type === 'gap';
    const past = it.status === 'past';
    // 위치 태그 하나로 통합: '🚌 대중교통 이동 중' / '🏫 캠퍼스 책상' / '⏳ 대기 중' / '🏠 집'
    const placeCls = isCommute ? 'tag-commute' : it.place === 'home' ? 'tag-home' : 'tag-campus';
    const placeTag = `<span class="tag tag-place ${placeCls}">${PLACE_ICON[it.place]} ${esc(PLACE_FULL[it.place])}</span>`;
    const safe = !it.rest && (it.place === 'drive' || it.place === 'walk') ? `<span class="tag tag-safe">${icon('alert', 12)} 음성·휴식만 추천</span>` : '';

    // 우측 상단 토글: [🍽️ 식사·이동 -35분] [☕ 휴식]
    const toggles = isGap && !past
      ? `<div class="tl-toggles">${
        it.canBuffer
          ? `<button type="button" class="pill-toggle" data-action="toggle-buffer" data-key="${esc(it.prefKey)}" aria-pressed="${it.bufferOn}" title="식사·이동 시간을 뺀 실제 가용 시간으로 계산해요">식사·이동 -${it.bufferMin}분</button>`
          : ''
      }<button type="button" class="pill-toggle pill-rest" data-action="toggle-rest" data-key="${esc(it.prefKey)}" data-date="${esc(dateStr)}" aria-pressed="${it.rest}" title="이번 공강은 할 일 없이 쉬어요">휴식</button></div>`
      : '';

    // 가용 시간 안내: 식사·이동 버퍼 / 이동 중 원격강의 수강
    const notes = [];
    if (!past && it.bufferOn) {
      notes.push(`<p class="net-note">실제 가용 ${it.net}분 <span>(총 ${it.duration}분 중 식사·이동 제외)</span></p>`);
    }
    if (!past && isCommute && it.busyMin > 0) {
      const names = Array.from(new Set(it.busy.flatMap((m) => m.names))).join('·');
      notes.push(`<p class="net-note net-note-remote">실제 가용 ${it.net}분 <span>(총 ${it.duration}분 중 '${esc(names)}' 수강 ${it.busyMin}분 제외 · 이동 중 수강)</span></p>`);
    }
    if (!past && it.lunchHint) {
      notes.push(`<p class="hint-soft">점심 시간대 공강이에요. 식사·이동 ${it.bufferMin}분을 빼고 계획해 볼까요? <button type="button" class="link-btn" data-action="toggle-buffer" data-key="${esc(it.prefKey)}">식사 시간 빼기</button></p>`);
    }

    let body;
    if (past) {
      body = '<p class="muted small">지나간 틈새예요.</p>';
    } else if (it.rest) {
      body = `<div class="rest-note"><strong>재충전 휴식 시간</strong><p>${REST_MESSAGE}</p></div>`;
    } else if (!it.recs.length) {
      body = `<p class="muted small">${it.avail < 10 ? (it.bufferOn ? '식사·이동을 빼면 남는 시간이 짧아요. 여유 있게 쉬어가요.' : '시간이 짧아요. 잠깐 숨 돌리며 쉬어가요.') : '지금 조건에 맞는 미션이 없어요. 할 일 보관함에 추가해 보세요.'}</p>`;
    } else {
      const swappable = canSwap(it);
      body = `<ul class="rec-list">${it.recs
        .map((r, i) => {
          const key = `${it.id}:${i}`;
          ui.recs[key] = { rec: r, block: it, slot: i, dateStr };
          return recRow(r, key, swappable);
        })
        .join('')}</ul>`;
    }
    const nowBadge = it.status === 'now' ? `<span class="badge badge-now">지금 · 남은 ${it.avail}분</span>` : '';
    const restBadge = it.rest ? '<span class="tag tag-rest">휴식</span>' : '';
    return `<li class="tl-item tl-block${it.rest ? ' is-rest' : ''}${stateCls}">
      <div class="tl-time"><span>${fmtTime(it.start)}</span><span>${fmtTime(it.end)}</span></div>
      <div class="tl-card">
        <div class="tl-top">
          <div class="tl-head">
            <div class="tl-title">${esc(blockTitle(it))}</div>
            <div class="tl-tags">${placeTag}${safe}${restBadge}${nowBadge}${past ? endedBadge : ''}</div>
          </div>
          ${toggles}
        </div>
        ${notes.join('')}
        ${body}
      </div>
    </li>`;
  }

  function weekChart(mins, todayIdx) {
    const max = Math.max(60, ...mins);
    const names = ['월', '화', '수', '목', '금', '토', '일'];
    const label = mins.map((m, i) => `${names[i]} ${m}분`).join(', ');
    const peakIdx = Math.max(...mins) > 0 ? mins.indexOf(Math.max(...mins)) : -1;
    const cols = mins
      .map((m, i) => {
        const h = m > 0 ? Math.max(5, Math.round((m / max) * 100)) : 0;
        return `<div class="bar-col${i === todayIdx ? ' is-today' : ''}${i === peakIdx ? ' is-peak' : ''}">
          <span class="bar-val">${m || ''}</span>
          <div class="bar-track"><div class="bar" style="height:${h}%"></div></div>
          <span class="bar-day">${names[i]}</span>
        </div>`;
      })
      .join('');
    return `<div class="bars" role="img" aria-label="요일별 되찾은 시간: ${esc(label)}">${cols}</div>`;
  }

  /* ---------- AI 맞춤 코칭 (Gemini) ---------- */
  /** 코칭 결과가 현재 화면 상태와 일치하는지 판단하는 서명 (시각은 제외 → 30초 갱신에도 유지) */
  function coachSig(plan, day) {
    return JSON.stringify([
      day,
      state.settings.mode,
      state.commute.mode,
      !!state.commute.remoteOnCampus,
      TeumCore.bufferOf(state),
      plan.blocks.map((b) => [b.start, b.end, b.net, b.rest ? 1 : 0, b.bufferOn ? 1 : 0]),
      state.tasks.filter((t) => !t.done).map((t) => t.id),
    ]);
  }

  /** 서버/Gemini로 보낼 요약 (필요한 정보만, 문자열은 서버에서 다시 정규화) */
  function buildCoachPayload(d) {
    const { plan, day, isToday, now, nowMin } = d;
    return {
      dayName: DAY_NAMES[day],
      isToday,
      nowTime: isToday ? fmtTime(nowMin) : '',
      energyMode: state.settings.mode === 'light' ? 'light' : 'focus',
      commuteMode: state.commute.mode,
      remoteOnCampus: !!state.commute.remoteOnCampus,
      bufferMin: TeumCore.bufferOf(state),
      classCount: plan.items.filter((i) => i.type === 'class').length,
      blocks: plan.blocks.map((b) => ({
        kind: b.type,
        dir: b.dir || '',
        start: fmtTime(b.start),
        end: fmtTime(b.end),
        duration: b.duration,
        net: b.net,
        place: b.place,
        rest: !!b.rest,
        bufferOn: !!b.bufferOn,
        bufferApplied: b.bufferApplied || 0,
        busyMin: b.busyMin || 0,
        status: b.status,
      })),
      tasks: state.tasks
        .filter((t) => !t.done)
        .slice(0, 12)
        .map((t) => ({ title: t.title, minutes: t.minutes, place: t.place, energy: t.energy, daysLeft: t.due ? daysUntil(t.due, now) : null })),
    };
  }

  const SOURCE_LABEL = { server: '배포 서버', 'browser-key': '내 API 키' };

  function renderBriefCard() {
    const d = ui.dash;
    if (!d) return;
    const { plan, day, isToday, now } = d;
    const dayWord = isToday ? '오늘' : `${DAY_NAMES[day]}요일`;
    const sig = coachSig(plan, day);
    const loading = ui.coachBusy === sig;
    const coach = ui.coach && ui.coach.sig === sig ? ui.coach : null;
    const brief = TeumCore.briefing(plan, { dayName: DAY_NAMES[day], mode: state.settings.mode, commuteMode: state.commute.mode });
    const canCoach = plan.hasClasses;

    let body;
    if (loading) {
      body = `<p class="brief-text brief-loading" role="status"><span class="spinner" aria-hidden="true"></span> Gemini AI가 ${esc(dayWord)} 공강을 분석 중...</p>`;
    } else if (coach) {
      const text = coach.advice || brief.text;
      body = `${coach.headline ? `<p class="brief-headline">${esc(coach.headline)}</p>` : ''}<p class="brief-text">${esc(text)}</p>`;
    } else {
      body = `<p class="brief-text">${esc(brief.text)}</p>`;
    }
    const isAI = !loading && coach && coach.engine === 'gemini';
    const badge = isAI
      ? `<span class="badge badge-ai">Gemini API 실시간 응답</span>${coach.source && SOURCE_LABEL[coach.source] ? `<span class="muted small">${esc(SOURCE_LABEL[coach.source])}</span>` : ''}`
      : '<span class="badge badge-smart">스마트 기본 분석</span>';
    const notice = !loading && coach && coach.notice ? `<p class="notice">${esc(coach.notice)}</p>` : '';

    $('#brief-card').innerHTML = `<div class="card-head brief-head">
        <h2>AI 틈새 브리핑</h2>
        <div class="brief-head-actions">
          <span class="badge badge-ai">${esc(DAY_NAMES[day])}요일</span>
          ${canCoach ? `<button type="button" class="btn btn-ai btn-sm" data-action="ai-coach" ${loading ? 'disabled aria-busy="true"' : ''}>AI 맞춤 코칭</button>` : ''}
        </div>
      </div>
      ${body}
      ${!loading && brief.chips.length ? `<div class="brief-chips">${brief.chips.map((c) => `<span class="tag tag-focus">${esc(c)}</span>`).join('')}</div>` : ''}
      ${notice}
      ${loading ? '' : `<div class="brief-foot">${badge}</div>`}`;
  }

  async function runCoach() {
    const d = ui.dash;
    if (!d || !d.plan.hasClasses) {
      toast('시간표를 먼저 입력하면 AI 코칭을 받을 수 있어요.', 'error');
      return;
    }
    const sig = coachSig(d.plan, d.day);
    if (ui.coachBusy === sig) return;
    const token = ++ui.coachToken;
    ui.coachBusy = sig;
    renderBriefCard();
    const brief = TeumCore.briefing(d.plan, { dayName: DAY_NAMES[d.day], mode: state.settings.mode, commuteMode: state.commute.mode });
    let result;
    try {
      const key = await TeumStorage.getApiKey();
      result = await TeumAI.briefing(buildCoachPayload(d), key, { headline: '', advice: brief.text });
    } catch (err) {
      result = { engine: 'smart', source: 'smart', headline: '', advice: brief.text, notice: '' };
    }
    if (token !== ui.coachToken) return;
    ui.coachBusy = '';
    ui.coach = { sig, ...result };
    renderBriefCard();
  }

  function renderDashboard() {
    const now = new Date();
    const dow = todayDow(now);
    const day = getViewDay(now);
    const isToday = day === dow;
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const dateStr = dateKey(dateForDay(day, now));
    const plan = TeumCore.planDay(state, day, isToday ? nowMin : null, now, { dateStr, swaps: ui.swaps });
    const stats = TeumCore.weekStats(state.logs, now);
    ui.recs = {};

    if (state.sampleLoaded) {
      $('#onboarding').innerHTML = state.settings.demoHidden
        ? ''
        : `<div class="demo-bar">
          <span class="badge badge-demo">현재 체험용 샘플 시간표로 보고 있어요</span>
          <div class="btn-row">
            <button type="button" class="btn btn-primary btn-sm" data-action="start-fresh">내 시간표로 새로 시작</button>
            <button type="button" class="btn btn-outline btn-sm" data-action="load-sample">샘플 다시 불러오기</button>
          </div>
          <button type="button" class="demo-close" data-action="dismiss-demo" aria-label="샘플 안내 배너 닫기" title="닫기">✕</button>
        </div>`;
    } else if (TeumStorage.isEmpty(state)) {
      $('#onboarding').innerHTML = `<div class="onboard">
          <div>
            <h2>내 시간표를 입력해 볼까요?</h2>
            <p>시간표와 통학 시간을 입력하면 그 사이에 숨어 있는 <strong>틈새시간</strong>을 자동으로 찾아드려요. 먼저 샘플로 체험해 볼 수도 있어요.</p>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-primary" data-action="tab" data-tab="schedule">내 시간표 입력하기</button>
            <button type="button" class="btn btn-outline" data-action="load-sample">샘플 다시 불러오기</button>
          </div>
        </div>`;
    } else {
      $('#onboarding').innerHTML = '';
    }

    // 요약 카드
    const dayWord = isToday ? '오늘' : `${DAY_NAMES[day]}요일`;
    const freePct = isToday && plan.totalFree ? Math.min(100, Math.round((stats.todayMin / plan.totalFree) * 100)) : null;
    $('#summary-cards').innerHTML = `
      <article class="stat stat-gap">
        <div class="stat-label">${dayWord} 확보된 틈새시간</div>
        <div class="stat-value">${plan.totalFree ? fmtDur(plan.totalFree) : '0분'}</div>
        <div class="stat-sub">통학 ${fmtDur(plan.commuteFree)} + 공강 ${fmtDur(plan.gapFree)}${plan.bufferTotal ? ` · 식사·이동 -${fmtDur(plan.bufferTotal)}` : ''}${plan.restTotal ? ` · 휴식 ${fmtDur(plan.restTotal)} 제외` : ''}</div>
      </article>
      <article class="stat stat-today">
        <div class="stat-label">오늘 되찾은 시간</div>
        <div class="stat-value">${stats.todayMin ? fmtDur(stats.todayMin) : '0분'}</div>
        <div class="stat-sub">${stats.todayCount}회 완료${freePct !== null ? ` · 틈새의 ${freePct}% 활용` : ''}</div>
      </article>
      <article class="stat stat-week">
        <div class="stat-label">숏폼 대신 지켜낸 이번 주 시간</div>
        <div class="stat-value">${stats.total ? fmtDur(stats.total) : '0분'}</div>
        <div class="stat-sub">숏폼 약 ${Math.round((stats.total * 60) / 45)}개 분량${stats.lastWeek ? ` · 지난주 ${stats.total >= stats.lastWeek ? '+' : '-'}${fmtDur(Math.abs(stats.total - stats.lastWeek))}` : ''}</div>
      </article>`;

    // 요일 칩
    // 월~금 칩 + (주말에 일정을 등록했다면) 토/일 칩
    const order = [1, 2, 3, 4, 5, 6, 0].filter((d) => (d >= 1 && d <= 5) || state.classes.some((c) => c.day === d));
    $('#day-chips').innerHTML = order
      .map((d) => {
        const sum = TeumCore.summarizeDay(d, state.classes);
        const cls = `day-chip${d === day ? ' is-active' : ''}${d === dow ? ' is-today' : ''}`;
        const aria = `${DAY_NAMES[d]}요일${d === dow ? ' (오늘)' : ''}${sum.label ? `, ${sum.label}` : ', 일정 없음'}`;
        return `<button type="button" class="${cls}" data-action="pick-day" data-day="${d}" aria-pressed="${d === day}" aria-label="${esc(aria)}" title="${esc(aria)}">${DAY_NAMES[d]}${sum.label ? `<small>${esc(sum.label)}</small>` : ''}</button>`;
      })
      .join('');
    $('#timeline-title').textContent = isToday ? '오늘의 틈새 타임라인' : `${DAY_NAMES[day]}요일 틈새 타임라인`;
    const weekend = dow === 0 || dow === 6;
    let banner = '';
    if (isToday) {
      banner = '';
    } else if (weekend) {
      banner = `<div class="banner banner-info"><span>오늘은 ${DAY_NAMES[dow]}요일이라 수업이 없어요. 공강이 잘 드러나는 <strong>${DAY_NAMES[day]}요일</strong> 틈새를 보여드려요. 위 요일 칩으로 다른 날도 확인해 보세요.</span></div>`;
    } else {
      banner = `<div class="banner banner-info"><span>오늘은 ${DAY_NAMES[dow]}요일이에요. <strong>${DAY_NAMES[day]}요일</strong> 틈새를 미리 보고 있어요.</span><button type="button" class="link-btn" data-action="today-day">오늘로 돌아가기</button></div>`;
    }
    // 원격강의는 집에서 듣는 것으로 계산했다는 점을 투명하게 알리고, 바꿀 수 있는 곳으로 안내
    if (plan.hasClasses && plan.remoteAtHome) {
      banner += `<div class="banner banner-note"><span>${
        plan.noCommute
          ? '이 날은 원격강의만 있어 <strong>통학 블록이 없어요</strong>.'
          : `원격강의는 집에서 듣는 것으로 보고, 통학을 <strong>첫 대면 일정(${fmtTime(plan.firstOnsite)})</strong> 기준으로 잡았어요.`
      } 캠퍼스에서 듣는다면 시간표·통학 탭에서 바꿔 주세요.</span><button type="button" class="link-btn" data-action="tab" data-tab="schedule">설정 바꾸기</button></div>`;
    }
    $('#day-banner').innerHTML = banner;

    // 타임라인
    const tl = $('#timeline');
    if (!plan.hasClasses) {
      tl.innerHTML = `<li class="empty">
        <p><strong>${DAY_NAMES[day]}요일에는 등록된 수업이 없어요.</strong></p>
        <p class="muted small">수업이 없는 날은 통학도 없다고 보고 틈새 블록을 만들지 않아요.</p>
        <button type="button" class="btn btn-outline" data-action="tab" data-tab="schedule">시간표 입력하러 가기</button>
      </li>`;
    } else {
      tl.innerHTML = plan.items.map((it) => renderTimelineItem(it, dateStr)).join('');
    }

    // 지금 추천 틈새 카드: 오늘이면 '현재 시각 기준 진행 중 / 가장 임박한 틈새', 다른 요일·주말 미리보기면 그 요일의 첫 틈새
    //  · 이미 끝난 블록, 휴식으로 정한 블록, 추천이 없는 블록(시간이 너무 짧음 등)은 건너뛴다
    const blocks = plan.blocks;
    const flashBtn = '<button type="button" class="btn btn-flash btn-block" data-action="flash-open">갑자기 생긴 틈새 (휴강·대기)</button>';
    const head = (badge) => `<div class="card-head"><h2>지금 추천 틈새</h2>${badge || ''}</div>`;
    const cur = blocks.find((b) => b.status === 'now');
    const restNow = cur && cur.rest ? cur : null;
    const target = restNow ? null : blocks.find((b) => b.status !== 'past' && !b.rest && b.recs.length) || null;
    let nowHtml;
    if (restNow) {
      nowHtml = `${head('<span class="badge badge-rest">휴식 중</span>')}
        <p class="now-time">${esc(blockTitle(restNow))}</p>
        <div class="rest-note"><strong>재충전 휴식 시간 · 남은 ${restNow.avail}분</strong><p>${REST_MESSAGE}</p></div>
        ${flashBtn}`;
    } else if (target) {
      const key = `${target.id}:0`;
      ui.recs[key] = ui.recs[key] || { rec: target.recs[0], block: target, slot: 0, dateStr };
      const r0 = target.recs[0];
      const live = target.status === 'now';
      const when = live ? `진행 중 · 남은 ${target.avail}분` : isToday ? '다음 틈새' : `${DAY_NAMES[day]}요일 첫 틈새`;
      const net = target.bufferOn ? `<p class="net-note">실제 가용 ${target.net}분 <span>(식사·이동 ${target.bufferApplied}분 제외)</span></p>` : '';
      nowHtml = `${head(`<span class="badge ${live ? 'badge-now' : 'badge-soft'}">${esc(when)}</span>`)}
        <p class="now-time">${esc(blockTitle(target))}</p>
        ${net}
        <div class="now-rec">
          <div class="rec-title">${esc(r0.title)}</div>
          <div class="rec-meta">${icon('clock', 13)} ${r0.minutes}분 · ${esc(PLACE_FULL[target.place])}${r0.reason ? ` · <span class="rec-reason">${esc(r0.reason)}</span>` : ''}</div>
          <div class="now-actions">
            <button type="button" class="btn btn-primary" data-action="start-rec" data-rec="${esc(key)}">${icon('play', 14)} 바로 시작</button>
            ${canSwap(target) ? `<button type="button" class="btn btn-ghost btn-swap" data-action="swap-rec" data-rec="${esc(key)}" aria-label="다른 추천 목록에서 고르기" title="다른 추천">${icon('swap', 14)} 다른 추천</button>` : ''}
          </div>
        </div>
        ${flashBtn}`;
    } else if (plan.hasClasses && isToday && !blocks.some((b) => b.status !== 'past')) {
      nowHtml = `${head()}<p class="muted">오늘 남은 틈새가 없어요. 수고 많았어요!</p>${flashBtn}`;
    } else if (plan.hasClasses && blocks.some((b) => b.status !== 'past' && b.rest)) {
      nowHtml = `${head()}<p class="muted">남은 틈새를 휴식으로 정했어요. 충분히 재충전하세요.</p>${flashBtn}`;
    } else {
      nowHtml = `${head()}<p class="muted">${plan.hasClasses ? '지금 바로 할 수 있는 미션이 없어요.' : '시간표를 입력하면 가장 가까운 틈새를 알려드려요.'}</p>${flashBtn}`;
    }
    $('#now-card').innerHTML = nowHtml;

    // AI 틈새 브리핑: 선택한 요일의 공강 패턴 요약 (기본은 스마트 규칙, [✨ AI 맞춤 코칭]으로 Gemini 응답)
    ui.dash = { plan, day, isToday, now, nowMin };
    renderBriefCard();

    $('#mini-week').innerHTML = `<div class="card-head"><h2>이번 주 되찾은 시간</h2><span class="muted small">단위: 분</span></div>${weekChart(stats.mins, mondayIndex(now))}`;

    const light = state.settings.mode === 'light';
    $('#guide-card').innerHTML = `<div class="card-head"><h2>${light ? '가벼운 모드' : '집중 모드'}</h2></div>
      <p class="muted">${light
        ? '오늘은 무리하지 않아도 괜찮아요. 복습·정리·휴식처럼 가벼운 미션과 짧은 시간 위주로 골라드려요.'
        : '틈새 길이에 맞는 집중 과제를 우선 추천해요. 내 할 일이 항상 먼저, 부족할 때만 추천 템플릿이 채워져요.'}</p>`;
  }

  /* ---------- 렌더: 할 일 ---------- */
  function renderFilters() {
    const mk = (group, items, current) =>
      items
        .map(([v, label]) => `<button type="button" class="chip chip-btn${current === v ? ' is-active' : ''}" data-action="filter" data-group="${group}" data-value="${v}" aria-pressed="${current === v}">${label}</button>`)
        .join('');
    $('#filter-place').innerHTML = mk('place', [['all', '장소 전체'], ['transit', '대중교통'], ['desk', '캠퍼스 책상'], ['any', '어디서나']], ui.taskFilter.place);
    $('#filter-energy').innerHTML = mk('energy', [['all', '에너지 전체'], ['focus', '집중'], ['light', '가벼움']], ui.taskFilter.energy);
  }

  function ddayChip(due) {
    if (!due) return '';
    const left = TeumData.daysUntil(due);
    if (left === null) return '';
    const text = left < 0 ? '기한 지남' : left === 0 ? 'D-Day' : `D-${left}`;
    const cls = left <= 1 ? ' tag-urgent' : '';
    return `<span class="tag tag-due${cls}">${text}</span>`;
  }

  function renderTasks() {
    renderFilters();
    const f = ui.taskFilter;
    const all = state.tasks;
    const open = all.filter((t) => !t.done).length;
    $('#task-count').textContent = `${open}개 남음 · 전체 ${all.length}개`;
    const list = all
      .filter((t) => (f.place === 'all' || t.place === f.place) && (f.energy === 'all' || t.energy === f.energy))
      .sort((a, b) => {
        if (a.done !== b.done) return a.done ? 1 : -1;
        const ad = a.due || '9999-99-99';
        const bd = b.due || '9999-99-99';
        if (ad !== bd) return ad < bd ? -1 : 1;
        return b.createdAt - a.createdAt;
      });
    const ul = $('#task-list');
    if (!list.length) {
      ul.innerHTML = `<li class="empty small">${all.length ? '조건에 맞는 할 일이 없어요.' : '아직 할 일이 없어요. 위에서 추가하거나 AI로 쪼개 보세요.'}</li>`;
      return;
    }
    ul.innerHTML = list
      .map(
        (t) => `<li class="task${t.done ? ' is-done' : ''}">
        <label class="task-check"><input type="checkbox" data-action="task-toggle" data-id="${esc(t.id)}" ${t.done ? 'checked' : ''} aria-label="완료 표시"><span class="checkmark">${icon('check', 14)}</span></label>
        <div class="task-body">
          <div class="task-title">${esc(t.title)}</div>
          ${t.tip ? `<div class="mission-tip"><b class="tip-k">TIP</b> ${esc(t.tip)}</div>` : ''}
          <div class="task-meta">
            <span class="tag">${icon('clock', 12)} ${t.minutes}분</span>
            <span class="tag">${esc(PLACE_LABEL[t.place])}</span>
            <span class="tag ${t.energy === 'light' ? 'tag-light' : 'tag-focus'}">${esc(ENERGY_LABEL[t.energy])}</span>
            <span class="tag">${esc(KIND_LABEL[t.kind] || '읽기')}</span>
            ${ddayChip(t.done ? '' : t.due)}
          </div>
        </div>
        <div class="task-actions">
          ${t.done ? '' : `<button type="button" class="icon-btn icon-btn-start" data-action="task-start" data-id="${esc(t.id)}" aria-label="타이머 시작: ${esc(t.title)}" title="바로 시작">${icon('play', 15)}</button>`}
          <button type="button" class="icon-btn" data-action="task-delete" data-id="${esc(t.id)}" aria-label="삭제: ${esc(t.title)}" title="삭제">${icon('trash', 15)}</button>
        </div>
      </li>`
      )
      .join('');
  }

  function renderAIPreview() {
    const box = $('#ai-preview');
    const btn = $('#ai-submit');
    btn.disabled = ui.aiLoading;
    btn.textContent = ui.aiLoading ? 'AI가 쪼개는 중…' : 'AI로 틈새 미션 쪼개기';
    if (ui.aiLoading) {
      box.innerHTML = '<div class="skeleton" aria-hidden="true"></div><div class="skeleton" aria-hidden="true"></div><div class="skeleton" aria-hidden="true"></div>';
      return;
    }
    const p = ui.preview;
    if (!p) {
      box.innerHTML = '';
      return;
    }
    const isAI = p.engine === 'gemini';
    const total = p.missions.reduce((a, m) => a + m.minutes, 0);
    box.innerHTML = `<div class="preview">
      <div class="preview-head">
        <span class="preview-badges">
          <span class="badge ${isAI ? 'badge-ai' : 'badge-smart'}">${isAI ? 'Gemini API 실시간 생성' : '스마트 기본 엔진'}</span>
          ${isAI && SOURCE_LABEL[p.source] ? `<span class="muted small">${esc(SOURCE_LABEL[p.source])}</span>` : ''}
        </span>
        <span class="muted small">총 ${p.missions.length}개 미션 · ${fmtDur(total)}</span>
      </div>
      ${p.notice ? `<p class="notice">${esc(p.notice)}</p>` : ''}
      <p class="preview-topic">「${esc(p.topic)}」${p.deadline ? ` · 마감 ${esc(p.deadline)}` : ''}</p>
      <ol class="mission-list">${p.missions
        .map(
          (m, i) => `<li class="mission">
          <span class="mission-no">${i + 1}</span>
          <div class="mission-body">
            <div class="mission-title">${esc(m.title)}</div>
            ${m.tip ? `<div class="mission-tip"><b class="tip-k">TIP</b> ${esc(m.tip)}</div>` : ''}
            <div class="task-meta">
              <span class="tag">${icon('clock', 12)} ${m.minutes}분</span>
              <span class="tag">${esc(PLACE_LABEL[m.place])}</span>
              <span class="tag tag-diff-${m.difficulty === '쉬움' ? 'easy' : m.difficulty === '어려움' ? 'hard' : 'mid'}">${esc(m.difficulty)}</span>
              <span class="tag ${m.energy === 'light' ? 'tag-light' : 'tag-focus'}">${esc(ENERGY_LABEL[m.energy])}</span>
            </div>
          </div>
        </li>`
        )
        .join('')}</ol>
      <button type="button" class="btn btn-mint btn-block" data-action="ai-add-all">내 할 일에 모두 담기</button>
    </div>`;
  }

  /* ---------- 렌더: 시간표 ---------- */
  function renderSchedule() {
    const c = state.commute;
    const setVal = (sel, v) => {
      const el = $(sel);
      if (document.activeElement !== el) el.value = v;
    };
    setVal('#commute-to', c.toSchool);
    setVal('#commute-from', c.fromSchool);
    setVal('#commute-mode', c.mode);
    setVal('#buffer-min', TeumCore.bufferOf(state));
    $('#commute-remote-campus').checked = !!c.remoteOnCampus;

    // 요일별 통학 자동 배치 결과 미리보기 (대면 일정 기준)
    const previewDays = [1, 2, 3, 4, 5, 6, 0].filter((d) => (d >= 1 && d <= 5) || state.classes.some((x) => x.day === d));
    $('#commute-preview').innerHTML = `<div class="commute-preview-title">요일별 통학 자동 배치</div><ul class="commute-days">${previewDays
      .map((d) => {
        const tl = TeumCore.buildTimeline(d, state.classes, c);
        const to = tl.items.find((i) => i.type === 'commute' && i.dir === 'to');
        const from = tl.items.find((i) => i.type === 'commute' && i.dir === 'from');
        let text;
        if (!tl.hasClasses) text = '<span class="muted">수업 없음</span>';
        else if (tl.noCommute) text = '<span class="muted">원격강의만 있어 통학 없음</span>';
        else {
          const base = `대면 ${fmtTime(tl.firstOnsite)}~${fmtTime(tl.lastOnsite)}`;
          text = `${to ? `등교 <strong>${fmtTime(to.start)}</strong>` : '등교 없음'} · ${from ? `하교 <strong>${fmtTime(from.end)}</strong>` : '하교 없음'} <span class="muted">(${base} 기준)</span>`;
        }
        return `<li><span class="cd-day">${DAY_NAMES[d]}</span><span>${text}</span></li>`;
      })
      .join('')}</ul>`;

    $('#commute-note').innerHTML =
      c.mode === 'transit'
        ? '<div class="banner banner-ok">대중교통 이동 중에는 읽기·문제풀이·음성 학습을 모두 추천해요.</div>'
        : `<div class="banner banner-warn">${icon('alert', 14)} <span><strong>${esc(COMMUTE_LABEL[c.mode])}</strong> 선택: 안전을 위해 이동 틈새에는 눈으로 읽는 공부를 제외하고 <strong>음성 복습·휴식</strong>만 추천해요.${c.mode === 'car' ? ' 운전 중에는 화면을 보지 마세요.' : ''}</span></div>`;

    const days = [1, 2, 3, 4, 5, 6, 0].filter((d) => d >= 1 && d <= 5 || state.classes.some((x) => x.day === d));
    const plans = days.map((d) => TeumCore.buildTimeline(d, state.classes, state.commute));
    let lo = 24 * 60;
    let hi = 0;
    plans.forEach((p) => p.items.forEach((it) => { lo = Math.min(lo, it.start); hi = Math.max(hi, it.end); }));
    if (lo >= hi) { lo = 8 * 60; hi = 18 * 60; }
    let rs = Math.floor(lo / 60) * 60;
    let re = Math.ceil(hi / 60) * 60;
    if (re - rs < 360) re = Math.min(1440, rs + 360);
    if (re - rs < 360) rs = Math.max(0, re - 360);
    const span = re - rs;
    const step = span > 480 ? 120 : 60;
    let ticks = '';
    for (let t = rs; t <= re; t += step) {
      ticks += `<span style="left:${((t - rs) / span) * 100}%">${pad2(Math.floor(t / 60))}</span>`;
    }

    $('#week-view').innerHTML = days
      .map((d, idx) => {
        const p = plans[idx];
        const mine = state.classes.filter((x) => x.day === d).sort((a, b) => toMin(a.start) - toMin(b.start));
        const segs = p.items
          .map((it) => {
            const left = ((it.start - rs) / span) * 100;
            const width = ((it.end - it.start) / span) * 100;
            const cls = it.type === 'class' ? 'wk-class' : it.type === 'commute' ? 'wk-commute' : 'wk-gap';
            const label = it.type === 'class' ? it.name : it.type === 'commute' ? '통학' : '공강';
            return `<div class="wk-seg ${cls}" style="left:${left}%;width:${width}%" title="${esc(label)} ${fmtTime(it.start)}~${fmtTime(it.end)}"><span>${esc(label)}</span></div>`;
          })
          .join('');
        const rows = mine.length
          ? mine
              .map(
                (x) => `<li><span class="wk-cname">${esc(TeumData.classMeta(x).name)}</span>${(() => { const m = TeumData.classMeta(x); return classTag(classKey(m.type, m.delivery)); })()}<span class="muted small">${esc(x.start)}~${esc(x.end)}</span><button type="button" class="icon-btn" data-action="class-delete" data-id="${esc(x.id)}" aria-label="삭제: ${esc(x.name)}" title="삭제">${icon('trash', 14)}</button></li>`
              )
              .join('')
          : '<li class="muted small">등록된 수업이 없어요.</li>';
        return `<div class="wk-day">
          <div class="wk-head"><strong>${DAY_NAMES[d]}요일</strong><span class="muted small">${p.hasClasses ? `${p.noCommute ? '통학 없음 · ' : ''}틈새 ${fmtDur(p.totalFree)}` : '수업 없음'}</span></div>
          <div class="wk-track">${segs}</div>
          <div class="wk-ticks" aria-hidden="true">${ticks}</div>
          <ul class="wk-classes">${rows}</ul>
        </div>`;
      })
      .join('');
  }
  const pad2 = (n) => String(n).padStart(2, '0');

  /* ---------- 렌더: 리포트 ---------- */
  function renderReport() {
    const now = new Date();
    const s = TeumCore.weekStats(state.logs, now);
    $('#report-week').innerHTML = `<div class="card-head"><h2>주간 틈새 활용 리포트</h2><span class="muted small">월~일 · 단위: 분</span></div>
      <div class="report-total"><strong>${s.total ? fmtDur(s.total) : '0분'}</strong> 되찾았어요
        <span class="muted small">${s.count}회 완료 · 숏폼 약 ${Math.round((s.total * 60) / 45)}개 분량</span></div>
      ${s.total ? '' : '<p class="muted small">아직 기록이 없어요. 대시보드에서 틈새 타이머를 완료해 보세요.</p>'}
      ${weekChart(s.mins, mondayIndex(now))}
      ${s.lastWeek ? `<p class="muted small cmp">지난주(${fmtDur(s.lastWeek)}) 대비 <strong class="${s.total >= s.lastWeek ? 'up' : 'down'}">${s.total >= s.lastWeek ? '+' : '-'}${fmtDur(Math.abs(s.total - s.lastWeek))}</strong></p>` : ''}`;

    const sum = s.commute + s.gap;
    const pc = sum ? Math.round((s.commute / sum) * 100) : 0;
    const pg = sum ? 100 - pc : 0;
    $('#report-ratio').innerHTML = `<div class="card-head"><h2>어디서 되찾았을까?</h2><span class="muted small">이번 주 · 통학 vs 공강</span></div>
      ${sum ? '' : '<p class="muted small">기록이 쌓이면 비율이 표시돼요.</p>'}
      <div class="ratio">
        <div class="ratio-row"><span>통학 이동 중</span><span>${fmtDur(s.commute)} · ${pc}%</span></div>
        <div class="progress"><div class="progress-fill progress-commute" style="width:${pc}%"></div></div>
      </div>
      <div class="ratio">
        <div class="ratio-row"><span>캠퍼스 공강</span><span>${fmtDur(s.gap)} · ${pg}%</span></div>
        <div class="progress"><div class="progress-fill progress-gap" style="width:${pg}%"></div></div>
      </div>`;

    const recent = state.logs.slice().sort((a, b) => b.ts - a.ts).slice(0, 5);
    $('#report-recent').innerHTML = `<div class="card-head"><h2>최근 완료 기록</h2></div>${
      recent.length
        ? `<ul class="log-list">${recent
            .map((l) => `<li><span class="tag ${l.blockType === 'commute' ? 'tag-commute' : 'tag-campus'}">${l.blockType === 'commute' ? '통학' : '공강'}</span><span class="log-title">${esc(l.title)}</span><span class="muted small">${esc(l.date.slice(5).replace('-', '/'))} · ${l.minutes}분</span></li>`)
            .join('')}</ul>`
        : '<p class="muted small">아직 완료한 틈새 미션이 없어요.</p>'
    }`;
  }

  async function renderKeyStatus() {
    const key = await TeumStorage.getApiKey();
    const box = $('#key-status');
    if (!key) {
      box.innerHTML = '<span class="dot dot-off"></span> 내 키 미등록 · 배포 서버 AI 또는 스마트 기본 엔진 사용';
      return;
    }
    const masked = key.length > 10 ? `${key.slice(0, 4)}••••••••${key.slice(-4)}` : '••••••••';
    box.innerHTML = `<span class="dot dot-on"></span> 키 등록됨 <code>${esc(masked)}</code> · 서버 AI를 쓸 수 없을 때 이 키로 호출`;
  }

  function renderAll() {
    renderHeader();
    renderDashboard();
    renderTasks();
    renderAIPreview();
    renderSchedule();
    renderReport();
    renderKeyStatus();
    renderAuth();
  }

  /* ---------- 탭 ---------- */
  function setTab(tab, updateHash = true) {
    if (!TABS.includes(tab)) tab = 'dashboard';
    ui.tab = tab;
    TABS.forEach((t) => {
      const panel = $(`#tab-${t}`);
      const btn = $(`#nav-${t}`);
      panel.hidden = t !== tab;
      btn.classList.toggle('is-active', t === tab);
      btn.setAttribute('aria-selected', String(t === tab));
      btn.tabIndex = t === tab ? 0 : -1;
    });
    if (updateHash && location.hash !== `#${tab}`) history.replaceState(null, '', `#${tab}`);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ---------- 틈새 타이머 ---------- */
  const RING_C = 2 * Math.PI * 96;

  function openTimer(spec) {
    if (ui.timer) {
      toast('이미 진행 중인 타이머가 있어요. 먼저 마무리해 주세요.');
      showTimerModal();
      return;
    }
    const total = Math.max(1, spec.minutes) * 60;
    ui.timer = { ...spec, totalSec: total, remaining: total, running: true, last: Date.now(), speed: 1, handle: null };
    $('#timer-speed').checked = false;
    ui.timer.handle = setInterval(tick, 250);
    $('#timer-title').textContent = spec.title;
    $('#timer-context').textContent = spec.context;
    showTimerModal();
    renderTimer();
  }

  function showTimerModal() {
    ui.lastFocus = document.activeElement;
    $('#timer-modal').hidden = false;
    document.body.classList.add('modal-open');
    $('#timer-toggle').focus();
  }

  function closeTimer() {
    if (ui.timer) clearInterval(ui.timer.handle);
    ui.timer = null;
    $('#timer-modal').hidden = true;
    document.body.classList.remove('modal-open');
    document.title = '틈캠 TeumCam · AI 틈새시간 캠퍼스 매니저';
    if (ui.lastFocus && typeof ui.lastFocus.focus === 'function') ui.lastFocus.focus();
  }

  function tick() {
    const t = ui.timer;
    if (!t || !t.running) return;
    const now = Date.now();
    t.remaining -= ((now - t.last) / 1000) * t.speed; // 벽시계 기준 → 탭이 백그라운드여도 정확
    t.last = now;
    if (t.remaining <= 0) {
      t.remaining = 0;
      completeTimer(false);
      return;
    }
    renderTimer();
  }

  function renderTimer() {
    const t = ui.timer;
    if (!t) return;
    const rem = Math.ceil(t.remaining);
    const text = `${pad2(Math.floor(rem / 60))}:${pad2(rem % 60)}`;
    $('#timer-time').textContent = text;
    $('#ring-fg').style.strokeDasharray = String(RING_C);
    $('#ring-fg').style.strokeDashoffset = String(RING_C * (1 - (t.totalSec - t.remaining) / t.totalSec));
    $('#timer-toggle').textContent = t.running ? '일시정지' : '이어하기';
    const elapsedMin = Math.floor((t.totalSec - t.remaining) / 60);
    $('#timer-sub').textContent = `${Math.round(t.totalSec / 60)}분 중 ${elapsedMin}분 집중`;
    document.title = `${text} · 틈캠 집중 중`;
  }

  function toggleTimer() {
    const t = ui.timer;
    if (!t) return;
    t.running = !t.running;
    t.last = Date.now();
    renderTimer();
  }

  function chime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      [660, 880].forEach((f, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = f;
        gain.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.18);
        gain.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + i * 0.18 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.18 + 0.3);
        osc.connect(gain).connect(ctx.destination);
        osc.start(ctx.currentTime + i * 0.18);
        osc.stop(ctx.currentTime + i * 0.18 + 0.32);
      });
      setTimeout(() => ctx.close(), 1000);
    } catch (e) { /* 소리는 선택 사항 */ }
  }

  function completeTimer(early) {
    const t = ui.timer;
    if (!t) return;
    const elapsed = t.totalSec - t.remaining;
    const minutes = early ? Math.round(elapsed / 60) : Math.round(t.totalSec / 60);
    if (early && minutes < 1) {
      toast('1분 이상 집중해야 기록돼요. 계속하거나 취소해 주세요.');
      return;
    }
    const now = new Date();
    state.logs.push({ id: uid('l'), date: dateKey(now), minutes, title: t.title, blockType: t.blockType, ts: now.getTime() });
    if (t.source === 'task') {
      const task = state.tasks.find((x) => x.id === t.ref);
      if (task) {
        task.done = true;
        task.doneAt = now.getTime();
      }
    }
    closeTimer();
    chime();
    commit(`${minutes}분 되찾기 완료! ${CHEER[Math.floor(Math.random() * CHEER.length)]}`);
  }

  function cancelTimer() {
    const t = ui.timer;
    if (!t) return;
    if (t.totalSec - t.remaining >= 60 && !window.confirm('진행 중인 타이머를 취소할까요? 기록은 저장되지 않아요.')) return;
    closeTimer();
  }

  function startFromRec(key) {
    const info = ui.recs[key];
    if (!info) return;
    const { rec, block } = info;
    openTimer({
      title: rec.title,
      minutes: rec.minutes,
      source: rec.source === 'task' ? 'task' : 'template',
      ref: rec.ref,
      blockType: block.type === 'commute' ? 'commute' : 'gap',
      context: `${blockTitle(block)} · ${PLACE_FULL[block.place]}`,
    });
  }

  /* ---------- 공강 토글 / 다른 추천 ---------- */
  /** 공강 카드 토글. buffer=식사·이동 버퍼(매주 반복) / rest=그 날짜 하루만 휴식 */
  async function toggleGapPref(kind, key, dateStr) {
    if (!/^d[0-6]:\d+-\d+$/.test(key || '')) return;
    state.gapPrefs = state.gapPrefs || {};
    const p = { buffer: false, rest: '', ...(state.gapPrefs[key] || {}) };
    let msg;
    if (kind === 'buffer') {
      p.buffer = !p.buffer;
      msg = p.buffer
        ? `식사·이동 ${TeumCore.bufferOf(state)}분을 뺐어요. 가용 시간과 추천을 다시 계산했어요.`
        : '식사·이동 시간을 되돌렸어요.';
    } else {
      p.rest = p.rest && p.rest === dateStr ? '' : dateStr;
      msg = p.rest ? '이번 공강은 재충전 휴식으로 정했어요. 할 일 압박 없이 쉬어요.' : '휴식을 해제했어요. 다시 할 일을 추천해 드려요.';
    }
    if (p.buffer || p.rest) state.gapPrefs[key] = p;
    else delete state.gapPrefs[key];
    await commit(msg);
    // 렌더로 버튼이 새로 그려지므로 키보드 사용자를 위해 같은 토글에 포커스를 되돌린다
    const again = document.querySelector(`[data-action="toggle-${kind}"][data-key="${key}"]`);
    if (again) again.focus({ preventScroll: true });
  }

  /* ---------- '🔄 다른 추천' 선택 목록 ---------- */
  /**
   * 후보 목록을 모달로 띄우고 사용자가 직접 하나를 고르게 한다.
   * (대시보드는 30초마다 다시 그려지므로 목록은 별도 모달에 둔다. 필요한 값은 복사해서 들고 있는다)
   * @param opts {context, items[], currentKey, disabledKeys[], onPick(item), restoreFocus()}
   */
  function openPicker(opts) {
    ui.picker = { ...opts, lastFocus: document.activeElement };
    $('#pick-context').textContent = opts.context || '';
    const disabled = opts.disabledKeys || [];
    $('#pick-list').innerHTML = opts.items
      .map((it, i) => {
        const isCur = it.key === opts.currentKey;
        const tpl = it.source === 'template' ? '<span class="tag tag-tpl">추천 템플릿</span>' : '<span class="tag tag-mine">내 할 일</span>';
        const off = disabled.includes(it.key);
        return `<li><button type="button" class="pick-item${isCur ? ' is-current' : ''}" data-action="pick-choose" data-index="${i}" ${isCur || off ? 'disabled' : ''}>
          <span class="pick-title">${esc(it.title)} ${tpl}${isCur ? ' <span class="badge badge-now">현재 추천</span>' : ''}${off ? ' <span class="badge badge-soft">다른 칸에서 추천 중</span>' : ''}</span>
          <span class="rec-meta">${icon('clock', 13)} ${it.minutes}분 · ${esc(PLACE_LABEL[it.place])} · ${esc(ENERGY_LABEL[it.energy])}${it.reason ? ` · <span class="rec-reason">${esc(it.reason)}</span>` : ''}</span>
        </button></li>`;
      })
      .join('');
    $('#pick-modal').hidden = false;
    document.body.classList.add('modal-open');
    const first = $('#pick-list .pick-item:not([disabled])') || $('#pick-modal [data-action="pick-close"].link-btn');
    if (first) first.focus();
  }

  function closePicker() {
    const p = ui.picker;
    ui.picker = null;
    $('#pick-modal').hidden = true;
    if (!ui.timer && !ui.flash) document.body.classList.remove('modal-open');
    return p;
  }

  function choosePick(index) {
    const p = ui.picker;
    const item = p && p.items[index];
    if (!item) return;
    closePicker();
    p.onPick(item);
    // 렌더로 버튼이 새로 그려질 수 있어, 가능하면 원래 있던 자리로 포커스를 돌려준다
    const again = p.restoreFocus && p.restoreFocus();
    const target = again || (p.lastFocus && document.contains(p.lastFocus) ? p.lastFocus : null);
    if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
  }

  /** '🔄 다른 추천': 같은 틈새의 후보 목록을 보여 주고, 고른 항목을 그 자리에 넣는다 */
  function swapRec(recKey) {
    const info = ui.recs[recKey];
    if (!info || !info.block || !info.block.pool) return;
    const { block, slot, dateStr } = info;
    const shownKeys = block.recs.map((r) => r.key);
    const swapKey = block.swapKey || `${dateStr}|${block.start}-${block.end}`;
    const cur = block.recs[slot];
    if (block.pool.length <= block.recs.length) {
      toast('조건에 맞는 다른 할 일이 더 없어요. 할 일 보관함에 추가해 보세요.');
      return;
    }
    openPicker({
      context: `${blockTitle(block)} · 바꿀 할 일을 골라 주세요`,
      items: block.pool,
      currentKey: cur.key,
      disabledKeys: shownKeys.filter((k) => k !== cur.key),
      onPick: (item) => {
        const chosen = shownKeys.slice();
        chosen[slot] = item.key;
        ui.swaps[swapKey] = chosen;
        renderDashboard();
        toast(`'${item.title}'(으)로 바꿨어요.`);
      },
      restoreFocus: () => document.querySelector(`[data-action="swap-rec"][data-rec="${recKey}"]`),
    });
  }

  /* ---------- 돌발 틈새 (휴강·대기 즉흥 타이머) ---------- */
  const flashPool = () => {
    const f = ui.flash;
    return TeumCore.recommendFlash(state, f.minutes, f.place, new Date(), 12);
  };
  /** 사용자가 목록에서 고른 항목(없거나 조건이 바뀌어 사라졌으면 1순위) */
  const flashCurrent = (pool) => pool.find((x) => x.key === ui.flash.pickKey) || pool[0];

  function renderFlash() {
    const f = ui.flash;
    if (!f) return;
    const chip = (field, v, label, cur) =>
      `<button type="button" class="chip chip-btn flash-chip${cur === v ? ' is-active' : ''}" data-action="flash-set" data-field="${field}" data-value="${v}" aria-pressed="${cur === v}">${label}</button>`;
    $('#flash-minutes').innerHTML = FLASH_MINUTES.map((m) => chip('minutes', m, `${m}분`, f.minutes)).join('');
    $('#flash-places').innerHTML = FLASH_PLACES.map(([v, label]) => chip('place', v, label, f.place)).join('');

    const pool = flashPool();
    const box = $('#flash-result');
    if (!pool.length) {
      box.innerHTML = '<p class="muted small">지금 조건에 맞는 미션이 없어요. 할 일 보관함에 추가해 보세요.</p>';
      return;
    }
    const r = flashCurrent(pool);
    const safe = f.place === 'drive' || f.place === 'walk' ? `<span class="tag tag-safe">${icon('alert', 12)} 음성·휴식만 추천</span>` : '';
    const tpl = r.source === 'template' ? '<span class="tag tag-tpl">추천 템플릿</span>' : '<span class="tag tag-mine">내 할 일</span>';
    box.innerHTML = `<div class="flash-rec">
        <div class="rec-title">${esc(r.title)} ${tpl}</div>
        <div class="rec-meta">${icon('clock', 13)} ${r.minutes}분 · ${esc(PLACE_LABEL[r.place])} · ${esc(ENERGY_LABEL[r.energy])}${r.reason ? ` · <span class="rec-reason">${esc(r.reason)}</span>` : ''} ${safe}</div>
        <div class="now-actions">
          <button type="button" class="btn btn-primary" data-action="flash-start">${icon('play', 14)} 바로 시작</button>
          ${pool.length > 1 ? '<button type="button" class="btn btn-ghost btn-swap" data-action="flash-swap" aria-label="다른 추천 목록에서 고르기">' + icon('swap', 14) + ' 다른 추천</button>' : ''}
        </div>
      </div>`;
  }

  function openFlash() {
    if (ui.timer) {
      toast('이미 진행 중인 타이머가 있어요. 먼저 마무리해 주세요.');
      showTimerModal();
      return;
    }
    const defaultPlace = state.commute.mode === 'car' ? 'transit' : 'desk';
    ui.flash = { minutes: 30, place: defaultPlace, pickKey: '', lastFocus: document.activeElement };
    $('#flash-modal').hidden = false;
    document.body.classList.add('modal-open');
    renderFlash();
    const first = $('#flash-minutes .is-active') || $('#flash-minutes button');
    if (first) first.focus();
  }

  function closeFlash() {
    const f = ui.flash;
    ui.flash = null;
    $('#flash-modal').hidden = true;
    if (!ui.timer) document.body.classList.remove('modal-open');
    if (f && f.lastFocus && typeof f.lastFocus.focus === 'function') f.lastFocus.focus();
  }

  function startFlash() {
    const f = ui.flash;
    if (!f) return;
    const pool = flashPool();
    if (!pool.length) return;
    const r = flashCurrent(pool);
    const placeLabel = (FLASH_PLACES.find(([v]) => v === f.place) || [])[1] || '';
    closeFlash(); // 닫으면서 트리거 버튼으로 포커스가 돌아가고, 타이머는 그 버튼을 기억한다
    openTimer({
      title: r.title,
      minutes: r.minutes,
      source: r.source === 'task' ? 'task' : 'template',
      ref: r.ref,
      blockType: f.place === 'desk' ? 'gap' : 'commute',
      context: `돌발 틈새 · ${f.minutes}분 · ${placeLabel}`,
    });
  }

  /* ---------- 이벤트 핸들러 ---------- */
  async function loadSample(confirmIfData) {
    // 내가 직접 만든 데이터가 있을 때만 덮어쓰기 확인 (샘플 상태에서 다시 불러오기는 바로 실행)
    if (confirmIfData && !state.sampleLoaded && !TeumStorage.isEmpty(state) && !window.confirm('현재 데이터가 샘플 데이터로 바뀌어요. 계속할까요? (API 키는 유지돼요)')) return;
    if (ui.timer) closeTimer();
    if (ui.flash) closeFlash();
    state = await TeumStorage.loadSample();
    ui.swaps = {};
    ui.viewDay = null;
    ui.preview = null;
    ui.taskFilter = { place: 'all', energy: 'all' };
    renderAll();
    setTab('dashboard');
    toast('샘플 시간표를 다시 불러왔어요. 모든 탭을 둘러보세요!', 'success');
  }

  async function startFresh() {
    const hasOwnTasks = state.tasks.some((t) => t.source !== 'sample');
    if (hasOwnTasks && !window.confirm('시간표와 할 일이 모두 비워져요. 계속할까요?')) return;
    if (ui.timer) closeTimer();
    if (ui.flash) closeFlash();
    state = await TeumStorage.startFresh(state);
    ui.swaps = {};
    ui.viewDay = null;
    ui.preview = null;
    ui.taskFilter = { place: 'all', energy: 'all' };
    renderAll();
    setTab('schedule');
    toast('깨끗하게 비웠어요. 통학 시간을 확인하고 내 수업을 추가해 보세요!', 'success');
  }

  /** AI 쪼개기에 알려줄 '실제 가용' 틈새 길이 (대시보드에서 보는 요일 기준, 식사·휴식 제외) */
  function currentSlots() {
    try {
      const d = ui.dash;
      if (!d || !d.plan.hasClasses) return { gaps: [], commute: [] };
      const live = d.plan.blocks.filter((b) => b.status !== 'past' && !b.rest && b.net >= 10);
      return {
        gaps: live.filter((b) => b.type === 'gap').map((b) => b.net),
        commute: live.filter((b) => b.type === 'commute').map((b) => b.net),
      };
    } catch (err) {
      return { gaps: [], commute: [] };
    }
  }

  async function onAIGenerate(e) {
    e.preventDefault();
    if (ui.aiLoading) return;
    const topic = $('#ai-topic').value.trim().replace(/\s+/g, ' ');
    if (!topic) {
      toast('쪼갤 과제나 목표를 입력해 주세요.', 'error');
      $('#ai-topic').focus();
      return;
    }
    const deadline = $('#ai-deadline').value;
    const place = $('#ai-place').value;
    const token = ++ui.aiToken;
    ui.aiLoading = true;
    ui.preview = null;
    renderAIPreview();
    let result;
    try {
      const key = await TeumStorage.getApiKey();
      result = await TeumAI.breakdown({ topic, deadline, place, slots: currentSlots() }, key);
    } catch (err) {
      result = { engine: 'smart', missions: TeumData.smartSplit({ topic, deadline, place }), notice: '' };
    }
    if (token !== ui.aiToken) return;
    ui.aiLoading = false;
    ui.preview = { topic, deadline, place, ...result };
    renderAIPreview();
  }

  function addPreviewToTasks() {
    const p = ui.preview;
    if (!p || !p.missions.length) return;
    const base = Date.now();
    p.missions.forEach((m, i) => {
      state.tasks.push({
        id: uid('t'),
        title: m.title,
        minutes: m.minutes,
        place: m.place,
        energy: m.energy,
        kind: m.kind || TeumData.inferKind(m.title),
        due: p.deadline || '',
        done: false,
        doneAt: null,
        source: p.engine,
        group: p.topic,
        tip: m.tip || '',
        createdAt: base + (p.missions.length - i), // 보관함에서 1단계가 먼저 보이도록
      });
    });
    const n = p.missions.length;
    ui.preview = null;
    $('#ai-topic').value = '';
    commit(`미션 ${n}개를 할 일 보관함에 담았어요.`);
  }

  function onTaskAdd(e) {
    e.preventDefault();
    const title = $('#task-title').value.trim().replace(/\s+/g, ' ');
    if (!title) {
      toast('할 일 제목을 입력해 주세요.', 'error');
      return;
    }
    state.tasks.push({
      id: uid('t'),
      title,
      minutes: Number($('#task-minutes').value),
      place: $('#task-place').value,
      energy: $('#task-energy').value,
      kind: TeumData.inferKind(title),
      due: '',
      done: false,
      doneAt: null,
      source: 'manual',
      group: '',
      createdAt: Date.now(),
    });
    $('#task-title').value = '';
    commit('할 일을 추가했어요.');
  }

  function onClassAdd(e) {
    e.preventDefault();
    const name = $('#class-name').value.trim().replace(/\s+/g, ' ');
    const day = Number($('#class-day').value);
    const start = $('#class-start').value;
    const end = $('#class-end').value;
    const s = toMin(start);
    const en = toMin(end);
    if (!name) return toast('과목명을 입력해 주세요.', 'error');
    if (!Number.isFinite(s) || !Number.isFinite(en)) return toast('시작·종료 시간을 입력해 주세요.', 'error');
    if (en <= s) return toast('종료 시간은 시작 시간보다 늦어야 해요.', 'error');
    const clash = state.classes.find((c) => c.day === day && s < toMin(c.end) && en > toMin(c.start));
    if (clash) return toast(`'${clash.name}' 수업(${clash.start}~${clash.end})과 시간이 겹쳐요.`, 'error');
    const typeSel = $('#class-type').value;
    const type = typeSel === 'work' ? 'work' : typeSel === 'activity' ? 'activity' : 'lecture';
    const delivery = type === 'lecture' ? (typeSel === 'remote' ? 'remote' : 'onsite') : '';
    state.classes.push({ id: uid('c'), day, name, start, end, type, delivery });
    state.sampleLoaded = false; // 시간표를 직접 고치면 더 이상 '체험용 샘플'이 아님
    $('#class-name').value = '';
    commit(`${DAY_NAMES[day]}요일 '${name}' 수업을 추가했어요.`);
  }

  function onCommuteChange() {
    const read = (sel, prev) => {
      const n = Math.round(Number($(sel).value));
      return Number.isFinite(n) ? Math.min(180, Math.max(0, n)) : prev;
    };
    const remoteChanged = $('#commute-remote-campus').checked !== !!state.commute.remoteOnCampus;
    state.commute = {
      toSchool: read('#commute-to', state.commute.toSchool),
      fromSchool: read('#commute-from', state.commute.fromSchool),
      mode: $('#commute-mode').value,
      remoteOnCampus: $('#commute-remote-campus').checked,
    };
    const buf = Math.round(Number($('#buffer-min').value));
    state.settings.bufferMin = Number.isFinite(buf) ? Math.min(90, Math.max(10, buf)) : TeumCore.bufferOf(state);
    commit(remoteChanged ? (state.commute.remoteOnCampus ? '원격강의도 캠퍼스에서 듣는 것으로 통학을 다시 계산했어요.' : '원격강의는 집에서 듣는 것으로 보고 통학을 다시 계산했어요.') : '');
  }

  async function onKeySave(e) {
    e.preventDefault();
    const input = $('#api-key-input');
    const key = input.value.trim();
    if (key.length < 20 || /\s/.test(key)) return toast('올바른 API 키 형식이 아니에요.', 'error');
    await TeumStorage.setApiKey(key);
    input.value = '';
    await renderKeyStatus();
    toast('API 키를 이 브라우저에 저장했어요.', 'success');
  }

  async function onKeyClear() {
    await TeumStorage.clearApiKey();
    $('#api-key-input').value = '';
    const res = $('#key-test-result');
    if (res) res.innerHTML = '';
    await renderKeyStatus();
    toast('API 키를 삭제했어요.');
  }

  /** [연결 테스트]: 입력창에 키가 있으면 그 키(저장 전 검증), 없으면 저장된 키로 서버·개인 키 경로를 각각 점검 */
  async function onKeyTest() {
    const btn = $('[data-action="key-test"]');
    const box = $('#key-test-result');
    if (btn.disabled) return;
    const typed = $('#api-key-input').value.trim();
    if (typed && (typed.length < 20 || /\s/.test(typed))) return toast('올바른 API 키 형식이 아니에요.', 'error');
    btn.disabled = true;
    btn.textContent = '테스트 중…';
    box.innerHTML = '<span class="spinner" aria-hidden="true"></span> Gemini 연결을 확인하는 중…';
    let r;
    try {
      const key = typed || (await TeumStorage.getApiKey());
      r = await TeumAI.testConnection(key);
    } catch (err) {
      r = { server: { ok: false, message: '테스트를 마치지 못했어요.' }, key: { state: 'none', message: '' } };
    }
    const row = (ok, label, msg) => `<li><span class="dot ${ok === true ? 'dot-on' : 'dot-off'}"></span><strong>${esc(label)}</strong> <span class="${ok === true ? 'test-ok' : 'muted'}">${ok === true ? '' : ok === 'none' ? '' : '확인 필요 · '}${esc(msg)}</span></li>`;
    box.innerHTML = `<ul class="test-list">${row(r.server.ok, '배포 서버 AI', r.server.message)}${row(r.key.state === 'ok' ? true : r.key.state === 'none' ? 'none' : false, `내 API 키${typed ? '(입력값)' : ''}`, r.key.message)}</ul>
      <p class="muted small">${r.server.ok || r.key.state === 'ok' ? '실제 Gemini AI를 사용할 수 있어요.' : '지금은 스마트 기본 엔진으로 동작해요. 앱은 문제없이 사용할 수 있어요.'}</p>`;
    btn.disabled = false;
    btn.textContent = '연결 테스트';
  }

  /* ---------- 클라우드 로그인 / 동기화 (선택 기능) ---------- */
  const cloudApi = () => TeumStorage.cloud;
  const userName = (u) => String((u && u.email) || '').split('@')[0] || '사용자';

  function renderAuth() {
    const box = $('#auth-area');
    if (!box) return;
    try {
      const cloud = cloudApi();
      const u = cloud.currentUser();
      if (!u) {
        box.innerHTML = '<button type="button" class="btn btn-auth" data-action="auth-open">로그인</button>';
      } else {
        const s = cloud.getStatus();
        const badge = s === 'synced'
          ? '<span class="sync-badge" role="status" title="클라우드에 동기화됨" aria-label="동기화됨">' + icon('cloud', 13) + ' <span class="sync-text">동기화됨</span></span>'
          : s === 'error'
            ? `<button type="button" class="sync-badge is-error" data-action="cloud-retry" title="${esc(cloud.getError() || '동기화에 실패했어요')} (눌러서 다시 시도)" aria-label="동기화 실패, 다시 시도">${icon('alert', 13)} <span class="sync-text">동기화 실패 · 재시도</span></button>`
            : '<span class="sync-badge is-syncing" role="status" title="동기화 중" aria-label="동기화 중"><span class="spinner" aria-hidden="true"></span><span class="sync-text">동기화 중…</span></span>';
        box.innerHTML = `<button type="button" class="auth-user" data-action="auth-open" title="${esc(u.email)}" aria-label="계정 메뉴: ${esc(u.email)}"><span class="auth-name">${esc(userName(u))}</span></button>${badge}`;
      }
      renderAuthModal();
    } catch (e) {
      /* 로그인 UI 오류가 앱을 멈추면 안 된다 */
    }
  }

  function setAuthMsg(text, info) {
    const el = $('#auth-msg');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-info', !!info);
  }

  function renderAuthModal() {
    if (!$('#auth-modal')) return;
    const cloud = cloudApi();
    const u = cloud.currentUser();
    const off = !cloud.available();
    $('#auth-guest').hidden = !!u || off;
    $('#auth-user').hidden = !u;
    $('#auth-off').hidden = !(off && !u);
    if (off && !u) {
      const st = cloud.configStatus();
      const detail = st === 'no-sdk'
        ? 'Supabase 라이브러리를 불러오지 못했어요. 네트워크 연결을 확인한 뒤 새로고침해 주세요.'
        : st === 'invalid'
          ? '설정 값이 올바르지 않아요. supabaseConfig.js의 SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY를 확인해 주세요.'
          : '배포하는 분께: supabaseConfig.js에 SUPABASE_URL과 SUPABASE_PUBLISHABLE_KEY를 붙여넣으면 로그인이 활성화돼요.';
      $('#auth-off-detail').textContent = detail;
    }
    if (u) {
      $('#auth-user-email').textContent = u.email;
      const s = cloud.getStatus();
      $('#auth-sync-line').innerHTML = s === 'synced'
        ? '<span class="dot dot-on"></span> 동기화됨 · 변경 사항이 자동으로 저장돼요'
        : s === 'error'
          ? `<span class="dot dot-off"></span> ⚠️ ${esc(cloud.getError() || '동기화에 실패했어요')}`
          : '<span class="spinner" aria-hidden="true"></span> 동기화 중…';
    }
    const signup = ui.auth.mode === 'signup';
    $('#auth-tab-signin').classList.toggle('is-active', !signup);
    $('#auth-tab-signup').classList.toggle('is-active', signup);
    $('#auth-tab-signin').setAttribute('aria-selected', String(!signup));
    $('#auth-tab-signup').setAttribute('aria-selected', String(signup));
    $('#auth-title').textContent = u ? '내 계정' : signup ? '회원가입' : '클라우드 로그인';
    $('#auth-submit').textContent = ui.auth.busy ? '처리 중…' : signup ? '회원가입' : '로그인';
    $('#auth-submit').disabled = ui.auth.busy;
    $('#auth-password').setAttribute('autocomplete', signup ? 'new-password' : 'current-password');
  }

  function openAuth() {
    if (ui.timer || ui.flash) return toast('진행 중인 타이머·모달을 먼저 닫아 주세요.');
    ui.authOpen = true;
    ui.auth.lastFocus = document.activeElement;
    setAuthMsg('');
    renderAuthModal();
    $('#auth-modal').hidden = false;
    document.body.classList.add('modal-open');
    setTimeout(() => {
      const el = cloudApi().currentUser() ? $('#auth-user [data-action="cloud-sync"]') : $('#auth-email');
      if (el && !el.closest('[hidden]')) el.focus({ preventScroll: true });
    }, 30);
  }

  function closeAuth() {
    if (!ui.authOpen) return;
    ui.authOpen = false;
    $('#auth-modal').hidden = true;
    if (!ui.timer && !ui.flash && !ui.picker) document.body.classList.remove('modal-open');
    const f = ui.auth.lastFocus;
    if (f && document.contains(f) && typeof f.focus === 'function') f.focus({ preventScroll: true });
  }

  /** 클라우드에서 받은 상태로 화면을 즉시 갱신 */
  function adoptCloudState(next) {
    if (ui.authOpen) closeAuth();
    if (ui.timer) closeTimer();
    if (ui.flash) closeFlash();
    if (ui.picker) closePicker();
    state = next;
    ui.swaps = {};
    ui.viewDay = null;
    ui.preview = null;
    ui.coach = null;
    ui.taskFilter = { place: 'all', energy: 'all' };
    renderAll();
  }

  /** 로그인 직후/세션 복원 시 초기 동기화: 서버 데이터가 있으면 불러오고, 없으면 로컬 데이터를 업로드 */
  async function runLoginSync() {
    let r;
    try {
      r = await cloudApi().syncOnLogin();
    } catch (e) {
      r = { ok: false };
    }
    renderAuth();
    if (!r || r.noop || r.error === 'cancelled' || r.error === 'not-signed-in') return;
    if (!r.ok) {
      toast('클라우드에 연결하지 못했어요. 로컬 데이터로 계속 쓸 수 있어요. 상단 경고 배지를 눌러 다시 시도해 주세요.', 'error');
      return;
    }
    if (r.source === 'cloud') {
      if (r.changed) {
        adoptCloudState(r.state);
        toast(r.backedUp ? '클라우드 데이터를 불러왔어요. (이 기기의 기존 로컬 데이터는 백업해 뒀어요)' : '클라우드에 저장된 데이터를 불러왔어요.', 'success');
      }
    } else if (r.source === 'local-uploaded') {
      if (r.changed) adoptCloudState(r.state);
      toast('처음 로그인이라 현재 데이터를 클라우드에 올렸어요. 이제 자동으로 동기화돼요.', 'success');
    } else if (r.source === 'local-wins') {
      toast('방금 수정한 내용을 클라우드에 저장했어요.', 'success');
    }
  }

  async function onAuthSubmit(e) {
    e.preventDefault();
    if (ui.auth.busy) return;
    const email = $('#auth-email').value.trim();
    const pw = $('#auth-password').value;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return setAuthMsg('이메일 형식을 확인해 주세요.');
    if (pw.length < 6) return setAuthMsg('비밀번호는 6자 이상이어야 해요.');
    const signup = ui.auth.mode === 'signup';
    ui.auth.busy = true;
    setAuthMsg('');
    renderAuthModal();
    let r;
    try {
      r = signup ? await cloudApi().signUp(email, pw) : await cloudApi().signIn(email, pw);
    } catch (err) {
      r = { ok: false, error: '요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.' };
    }
    ui.auth.busy = false;
    if (!r.ok) {
      renderAuthModal();
      setAuthMsg(r.error);
      return;
    }
    $('#auth-password').value = '';
    if (r.needsConfirm) {
      ui.auth.mode = 'signin';
      renderAuthModal();
      setAuthMsg('가입 확인 메일을 보냈어요. 메일의 링크로 인증한 뒤 로그인해 주세요.', true);
      return;
    }
    closeAuth();
    renderAuth();
    toast(`${userName(cloudApi().currentUser())}님, ${signup ? '가입하고 ' : ''}로그인했어요.`, 'success');
    await runLoginSync();
  }

  async function onLogout() {
    try {
      await cloudApi().signOut();
    } catch (e) {
      /* 로그아웃 실패해도 로컬 모드로 복귀 */
    }
    closeAuth();
    renderAuth();
    toast('로그아웃했어요. 이 기기의 로컬 모드로 계속 쓸 수 있어요.');
  }

  async function onCloudSync() {
    const cloud = cloudApi();
    if (!cloud.currentUser()) return;
    if (!cloud.isReady()) {
      await runLoginSync();
      return;
    }
    const f = await cloud.flush();
    const rc = await cloud.checkRemote();
    renderAuth();
    if (rc && rc.changed) {
      adoptCloudState(rc.state);
      toast('다른 기기의 변경 내용을 불러왔어요.', 'success');
    } else if (f && f.ok) toast('동기화됨', 'success');
    else toast(cloud.getError() || '동기화에 실패했어요. 잠시 후 다시 시도해 주세요.', 'error');
  }

  let lastRemoteCheck = 0;
  /** 탭에 돌아오거나 네트워크가 복구됐을 때: 다른 기기에서 바뀐 내용 확인 (진행 중인 타이머·모달이 있으면 건너뜀) */
  async function refreshRemote() {
    try {
      const cloud = cloudApi();
      if (!cloud.currentUser() || ui.timer || ui.flash || ui.picker || ui.authOpen) return;
      const nowTs = Date.now();
      if (nowTs - lastRemoteCheck < 10000) return;
      lastRemoteCheck = nowTs;
      if (cloud.getStatus() === 'error') {
        if (cloud.isReady()) await cloud.flush();
        else await runLoginSync();
        renderAuth();
        return;
      }
      const rc = await cloud.checkRemote();
      if (rc && rc.changed) {
        adoptCloudState(rc.state);
        toast('다른 기기에서 바꾼 내용을 불러왔어요.', 'success');
      }
    } catch (e) {
      /* 조용히 무시 */
    }
  }

  async function setupCloud() {
    try {
      const cloud = cloudApi();
      cloud.onStatus(() => renderAuth());
      cloud.onAuth((ev) => {
        if (ev.type === 'signed-in') {
          renderAuth();
          runLoginSync();
        } else if (ev.type === 'signed-out') {
          renderAuth();
          if (ui.authOpen) closeAuth();
          toast('로그인이 해제되어 로컬 모드로 돌아왔어요.');
        }
      });
      renderAuth();
      if (!cloud.available()) return;
      const u = await cloud.init();
      renderAuth();
      if (u) await runLoginSync();
    } catch (e) {
      /* 클라우드 초기화에 실패해도 로컬 모드로 계속 */
    }
  }

  function onClick(e) {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const { action } = el.dataset;
    switch (action) {
      case 'tab': setTab(el.dataset.tab); break;
      case 'goto-ai':
        setTab('tasks');
        setTimeout(() => $('#ai-topic').focus({ preventScroll: true }), 350);
        break;
      case 'toggle-mode':
        state.settings.mode = state.settings.mode === 'light' ? 'focus' : 'light';
        commit(state.settings.mode === 'light' ? '가벼운 모드: 복습·정리·휴식 위주로 추천해요.' : '집중 모드: 집중 과제를 우선 추천해요.');
        break;
      case 'load-sample': loadSample(true); break;
      case 'start-fresh': startFresh(); break;
      case 'restore-sample': loadSample(true); break;
      case 'reset-data':
        if (window.confirm(`시간표·할 일·완료 기록을 모두 지울까요? (API 키는 유지돼요)${cloudApi().currentUser() ? '\n로그인 중이라 클라우드에 저장된 데이터도 함께 비워져요.' : ''}`)) {
          if (ui.timer) closeTimer();
          if (ui.flash) closeFlash();
          TeumStorage.reset().then((fresh) => {
            state = fresh;
            ui.swaps = {};
            ui.viewDay = null;
            ui.preview = null;
            renderAll();
            toast('모든 데이터를 초기화했어요.');
          });
        }
        break;
      case 'dismiss-demo':
        state.settings.demoHidden = true;
        commit('안내 배너를 닫았어요. 샘플은 리포트·설정 탭에서 다시 불러올 수 있어요.');
        break;
      case 'toggle-buffer': toggleGapPref('buffer', el.dataset.key); break;
      case 'toggle-rest': toggleGapPref('rest', el.dataset.key, el.dataset.date); break;
      case 'swap-rec': swapRec(el.dataset.rec); break;
      case 'flash-open': openFlash(); break;
      case 'flash-close': closeFlash(); break;
      case 'flash-set':
        if (ui.flash) {
          if (el.dataset.field === 'minutes') ui.flash.minutes = Number(el.dataset.value);
          else ui.flash.place = el.dataset.value;
          ui.flash.pickKey = '';
          renderFlash();
          const again = document.querySelector(`#flash-modal [data-field="${el.dataset.field}"][data-value="${el.dataset.value}"]`);
          if (again) again.focus();
        }
        break;
      case 'flash-swap':
        if (ui.flash) {
          const pool = flashPool();
          if (pool.length < 2) break;
          const f = ui.flash;
          openPicker({
            context: `${f.minutes}분 · ${(FLASH_PLACES.find(([v]) => v === f.place) || [])[1] || ''} · 하고 싶은 걸 골라 주세요`,
            items: pool,
            currentKey: flashCurrent(pool).key,
            onPick: (item) => {
              if (!ui.flash) return;
              ui.flash.pickKey = item.key;
              renderFlash();
            },
            restoreFocus: () => $('#flash-result [data-action="flash-swap"]'),
          });
        }
        break;
      case 'pick-choose': choosePick(Number(el.dataset.index)); break;
      case 'pick-close': {
        const p = closePicker();
        if (p && p.lastFocus && document.contains(p.lastFocus)) p.lastFocus.focus({ preventScroll: true });
        break;
      }
      case 'flash-start': startFlash(); break;
      case 'pick-day': ui.viewDay = Number(el.dataset.day); renderDashboard(); break;
      case 'today-day': ui.viewDay = new Date().getDay(); renderDashboard(); break;
      case 'start-rec': startFromRec(el.dataset.rec); break;
      case 'task-start': {
        const t = state.tasks.find((x) => x.id === el.dataset.id);
        if (t) {
          openTimer({
            title: t.title,
            minutes: t.minutes,
            source: 'task',
            ref: t.id,
            blockType: t.place === 'transit' ? 'commute' : 'gap',
            context: `할 일 보관함 · ${PLACE_LABEL[t.place]}`,
          });
        }
        break;
      }
      case 'task-delete':
        state.tasks = state.tasks.filter((x) => x.id !== el.dataset.id);
        commit();
        break;
      case 'class-delete':
        state.classes = state.classes.filter((x) => x.id !== el.dataset.id);
        state.sampleLoaded = false;
        commit('수업을 삭제했어요. 틈새 블록이 다시 계산됐어요.');
        break;
      case 'filter':
        ui.taskFilter[el.dataset.group] = el.dataset.value;
        renderTasks();
        break;
      case 'ai-example':
        $('#ai-topic').value = el.dataset.text;
        $('#ai-topic').focus();
        break;
      case 'ai-add-all': addPreviewToTasks(); break;
      case 'clear-key': onKeyClear(); break;
      case 'key-test': onKeyTest(); break;
      case 'auth-open': openAuth(); break;
      case 'auth-close': closeAuth(); break;
      case 'auth-tab':
        ui.auth.mode = el.dataset.mode === 'signup' ? 'signup' : 'signin';
        setAuthMsg('');
        renderAuthModal();
        break;
      case 'auth-logout': onLogout(); break;
      case 'cloud-sync': onCloudSync(); break;
      case 'cloud-retry': onCloudSync(); break;
      case 'ai-coach': runCoach(); break;
      case 'timer-toggle': toggleTimer(); break;
      case 'timer-finish': completeTimer(true); break;
      case 'timer-cancel': cancelTimer(); break;
      default: break;
    }
  }

  function onChange(e) {
    const el = e.target;
    if (el.matches('[data-action="task-toggle"]')) {
      const t = state.tasks.find((x) => x.id === el.dataset.id);
      if (t) {
        t.done = el.checked;
        t.doneAt = el.checked ? Date.now() : null;
        commit();
      }
    } else if (el.id === 'timer-speed' && ui.timer) {
      ui.timer.speed = el.checked ? 60 : 1;
      ui.timer.last = Date.now();
    } else if (el.matches('#commute-to, #commute-from, #commute-mode, #commute-remote-campus, #buffer-min')) {
      onCommuteChange();
    }
  }

  function bindEvents() {
    document.addEventListener('click', onClick);
    document.addEventListener('change', onChange);
    $('#ai-form').addEventListener('submit', onAIGenerate);
    $('#task-form').addEventListener('submit', onTaskAdd);
    $('#class-form').addEventListener('submit', onClassAdd);
    $('#key-form').addEventListener('submit', onKeySave);
    $('#auth-form').addEventListener('submit', onAuthSubmit);
    $('#commute-form').addEventListener('submit', (e) => e.preventDefault());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshRemote();
    });
    window.addEventListener('online', () => { lastRemoteCheck = 0; refreshRemote(); });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (ui.authOpen) {
        closeAuth();
        return;
      }
      if (ui.picker) {
        const p = closePicker();
        if (p && p.lastFocus && document.contains(p.lastFocus)) p.lastFocus.focus({ preventScroll: true });
      } else if (ui.timer) cancelTimer();
      else if (ui.flash) closeFlash();
    });
    window.addEventListener('hashchange', () => setTab(location.hash.slice(1), false));
  }

  async function init() {
    state = await TeumStorage.load();
    const today = dateKey(new Date());
    $('#ai-deadline').min = today;
    bindEvents();
    renderAll();
    setTab(TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'dashboard', false);
    window.scrollTo(0, 0);
    setupCloud(); // 선택 기능: 실패해도 로컬 모드로 계속 (기다리지 않음)
    // 1분마다 현재 시각 기준으로 틈새 상태 갱신
    setInterval(() => {
      renderHeader();
      if (ui.tab === 'dashboard') renderDashboard();
    }, 30000);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
