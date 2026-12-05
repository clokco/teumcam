'use strict';
/**
 * 틈캠 자체 점검 스크립트 (브라우저 없이 Node로 실행)
 *   node tests/selfcheck.js
 * ① 공강 계산 음수·겹침 ② 샘플 데이터가 모든 탭을 채우는지 ③ API 키 없이 AI 쪼개기 동작 ④ 안전 로직 등을 검증한다.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
let fetchImpl = () => Promise.reject(new TypeError('network down'));
const store = {};
const ctx = vm.createContext({
  console,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  AbortController,
  fetch: (...a) => fetchImpl(...a),
  window: {
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
  },
  document: { addEventListener() {} },
});
['supabaseConfig.js', 'data.js', 'storage.js', 'aiShared.js', 'aiService.js', 'app.js'].forEach((f) => {
  vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx, { filename: f });
});
const get = (name) => vm.runInContext(name, ctx);
const TeumData = get('TeumData');
const TeumCore = get('TeumCore');
const TeumAI = get('TeumAI');
const TeumStorage = get('TeumStorage');

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) { pass += 1; console.log(`  PASS  ${label}`); } else { fail += 1; console.log(`  FAIL  ${label}`); }
};
const section = (t) => console.log(`\n== ${t}`);

(async () => {
  /* ---------- ① 공강 계산 ---------- */
  section('① 공강 시간 자동 계산 (음수·겹침)');
  const commute = { toSchool: 35, fromSchool: 35, mode: 'transit' };
  const cls = (day, start, end, id) => ({ id: id || `${day}${start}`, day, name: 'X', start, end });

  const t1 = TeumCore.buildTimeline(3, [cls(3, '10:30', '12:00'), cls(3, '13:10', '14:40')], commute);
  ok(t1.items.map((i) => `${i.type}:${i.start}-${i.end}`).join('|') === 'commute:595-630|class:630-720|gap:720-790|class:790-880|commute:880-915', '기본: 통학35 + 공강70 + 통학35');
  ok(t1.totalFree === 140, `수요일 총 틈새 2시간 20분 (실제 ${t1.totalFree}분)`);

  const t2 = TeumCore.buildTimeline(1, [cls(1, '09:00', '10:30'), cls(1, '10:40', '12:00')], commute);
  ok(t2.items.filter((i) => i.type === 'gap').length === 0, '10분 공강은 틈새로 만들지 않음(15분 미만)');
  const t3 = TeumCore.buildTimeline(1, [cls(1, '09:00', '10:30'), cls(1, '10:45', '12:00')], commute);
  ok(t3.items.filter((i) => i.type === 'gap').length === 1, '정확히 15분 공강은 틈새로 인정');

  const t4 = TeumCore.buildTimeline(1, [cls(1, '09:00', '12:00'), cls(1, '10:00', '11:00'), cls(1, '13:00', '14:00')], commute);
  const g4 = t4.items.filter((i) => i.type === 'gap');
  ok(g4.length === 1 && g4[0].start === 720 && g4[0].end === 780, '다른 수업에 완전히 포함된 수업이 있어도 공강 위치가 정확(12:00~13:00)');
  ok(t4.items.some((i) => i.overlap), '겹치는 수업은 overlap 표시');

  const t5 = TeumCore.buildTimeline(1, [cls(1, '10:00', '09:00'), cls(1, 'xx', '11:00'), cls(1, '11:00', '11:00')], commute);
  ok(!t5.hasClasses && t5.items.length === 0, '종료<=시작, 잘못된 시간 형식은 무시');

  const t6 = TeumCore.buildTimeline(1, [cls(1, '00:20', '01:00')], { toSchool: 60, fromSchool: 60, mode: 'transit' });
  ok(t6.items.every((i) => i.start >= 0 && i.end <= 1440), '자정 경계에서 시간이 0~24시 범위로 클램프');

  const t7 = TeumCore.buildTimeline(1, [cls(1, '09:00', '10:00')], { toSchool: 0, fromSchool: 0, mode: 'walk' });
  ok(t7.blocks.length === 0, '통학 0분이면 통학 블록 없음');

  // 퍼징: 무작위 시간표 5000회, 불변식 검증
  let violations = 0;
  const rnd = (n) => Math.floor(Math.random() * n);
  const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  for (let n = 0; n < 5000; n += 1) {
    const list = Array.from({ length: rnd(7) }, () => {
      const s = rnd(1380);
      return cls(2, hm(s), hm(Math.min(1439, s + rnd(240) - 20)));
    });
    const cm = { toSchool: rnd(200), fromSchool: rnd(200), mode: ['transit', 'car', 'walk'][rnd(3)] };
    const tl = TeumCore.buildTimeline(2, list, cm);
    const classes = tl.items.filter((i) => i.type === 'class');
    for (const it of tl.items) {
      if (!(it.duration > 0) || it.start < 0 || it.end > 1440) violations += 1;
      if (it.type === 'gap' && it.duration < 15) violations += 1;
      if (it.type !== 'class') {
        if (classes.some((c) => it.start < c.end && it.end > c.start)) violations += 1; // 틈새와 수업이 겹치면 안 됨
        if (tl.blocks.some((b) => b !== it && it.start < b.end && it.end > b.start)) violations += 1; // 틈새끼리도 겹치면 안 됨
      }
    }
    const sum = tl.blocks.reduce((a, b) => a + b.duration, 0);
    if (sum !== tl.totalFree || sum < 0) violations += 1;
  }
  ok(violations === 0, `무작위 시간표 5000건에서 음수/겹침/범위 이탈 0건 (위반 ${violations})`);

  /* ---------- ② 샘플 데이터 ---------- */
  section('② 샘플 데이터 → 모든 탭 채움');
  const fixedNow = new Date(2026, 10, 25, 10, 45); // 2026-11-25 (수) 10:45
  const sample = TeumData.createSampleState(fixedNow);
  ok(sample.classes.length === 18, `시간표 ${sample.classes.length}개 (월4·화5·수4·목4·금1)`);
  ok(sample.classes.every((c) => !/\d{3}호|관\s?\d|강의실/.test(c.name)), '강의실 호수 등 개인 정보 없음');
  ok(sample.tasks.map((t) => `${t.minutes}/${t.place}/${t.energy}`).join(',') === '20/desk/focus,15/transit/light,30/desk/focus,45/desk/focus,15/transit/light,20/desk/focus,10/any/light,25/desk/light,20/transit/focus', '할 일 9개(기존 8 + 대중교통 집중 1)의 시간/장소/에너지가 사양과 일치');
  ok(sample.tasks[0].title === '경영분석 강의 필기 핵심 공식 3개 복습' && sample.tasks[7].title === '글로벌경영 원격강의 퀴즈 복습' && sample.tasks[8].title === '전공 핵심 개념 플래시카드 15장 복습', '할 일 제목(1·8·9번) 일치');
  const typeCount = (d) => ['lecture', 'work', 'activity'].map((t) => sample.classes.filter((c) => c.day === d && TeumData.classMeta(c).type === t).length).join('/');
  ok(['1', '2', '3', '4', '5'].map((d) => typeCount(Number(d))).join(' ') === '4/0/0 3/1/1 3/1/0 3/1/0 0/1/0', '일정 type 구분 (강의/근로/동아리: 월4·화3/1/1·수3/1·목3/1·금 근로1)');
  ok(sample.classes.every((c) => !/\((원격|대면)강의\)/.test(c.name)) && sample.classes.filter((c) => c.delivery === 'remote').length === 3, '이름에서 (원격강의) 표기를 분리해 delivery로 보관');
  const sum = (d) => TeumCore.summarizeDay(d, sample.classes).label;
  ok([1, 2, 3, 4, 5].map(sum).join(' | ') === '4강 | 3강·2일정 | 3강·1일정 | 3강·1일정 | 근로 1', `요일 칩 문구 (${[1, 2, 3, 4, 5].map(sum).join(' | ')})`);
  const legacy = TeumStorage.normalize({ classes: [{ id: 'a', day: 1, name: '글로벌경영 (원격강의)', start: '09:00', end: '10:00' }, { id: 'b', day: 1, name: '교내 근로', start: '11:00', end: '12:00' }, { id: 'c', day: 1, name: '독서 동아리', start: '13:00', end: '14:00' }] });
  ok(legacy.classes[0].name === '글로벌경영' && legacy.classes[0].delivery === 'remote' && legacy.classes[1].type === 'work' && legacy.classes[2].type === 'activity', '구버전 저장 데이터(type 없음)도 type/delivery로 자동 변환');
  ok([1, 2, 3, 4, 5].every((d) => sample.classes.some((c) => c.day === d)), '월~금 모두 수업 존재');
  ok(sample.commute.toSchool === 35 && sample.commute.fromSchool === 35, '왕복 통학 35분');
  ok(sample.tasks.length === 9, `할 일 ${sample.tasks.length}개`);
  ok(sample.logs.length > 5, `완료 기록 ${sample.logs.length}건`);
  ok(sample.logs.every((l) => l.date <= TeumData.dateKey(fixedNow) || TeumData.dateKey(new Date(l.ts)) <= TeumData.dateKey(fixedNow)), '미래 날짜 기록 없음');

  // 저장 → 정규화 → 로드 왕복
  // 첫 접속(저장 데이터 없음) → 샘플 자동 로드, v1 잔여 데이터 정리, '새로 시작' 동작
  Object.keys(store).forEach((k) => delete store[k]);
  store['teumcam:v1:state'] = JSON.stringify({ classes: [{ id: 'old', day: 1, name: '옛날 잘못된 시간표', start: '09:00', end: '10:00' }] });
  store['teumcam:v1:geminiKey'] = 'AIzaOLDKEY1234567890ABCD';
  const first = await TeumStorage.load();
  ok(first.sampleLoaded && first.classes.length === 18 && !first.classes.some((c) => c.name.includes('옛날')), '첫 접속: 이전(v1) 데이터는 무시되고 새 샘플 시간표가 자동으로 채워짐');
  ok(!('teumcam:v1:state' in store) && 'teumcam_v2:state' in store, 'v1 상태 키 삭제 + v2 키로 저장');
  ok((await TeumStorage.getApiKey()) === 'AIzaOLDKEY1234567890ABCD' && !('teumcam:v1:geminiKey' in store), '기존 API 키는 v2로 이전');
  first.logs.push({ id: 'real', date: TeumData.dateKey(fixedNow), minutes: 15, title: '내가 한 것', blockType: 'gap', ts: Date.now(), sample: false });
  first.settings.mode = 'light';
  const fresh = await TeumStorage.startFresh(first);
  ok(fresh.classes.length === 0 && fresh.tasks.length === 0 && !fresh.sampleLoaded, '[내 시간표로 새로 시작] 시간표·할 일 비움');
  ok(fresh.logs.length === 1 && fresh.logs[0].id === 'real' && fresh.commute.toSchool === 35 && fresh.settings.mode === 'light', '샘플 가짜 기록만 제거, 내 기록·통학·모드는 유지');
  const reloaded = await TeumStorage.load();
  ok(reloaded.classes.length === 0 && !reloaded.sampleLoaded, '비운 뒤 재접속해도 샘플이 다시 채워지지 않음');
  Object.keys(store).forEach((k) => delete store[k]);

  await TeumStorage.save(sample);
  const loaded = await TeumStorage.load();
  ok(loaded.classes.length === sample.classes.length && loaded.tasks.length === 9 && loaded.logs.length === sample.logs.length, '저장/불러오기 왕복 손실 없음');

  for (const mode of ['focus', 'light']) {
    const st = { ...loaded, settings: { mode } };
    let allOk = true;
    for (let d = 1; d <= 5; d += 1) {
      const plan = TeumCore.planDay(st, d, null, fixedNow);
      if (!plan.hasClasses || plan.totalFree <= 0) allOk = false;
      plan.blocks.forEach((b) => { if (b.recs.length !== 2) allOk = false; });
    }
    ok(allOk, `[${mode}] 월~금 모든 틈새 블록에 추천 Top 2 생성`);
  }
  const wed = TeumCore.planDay(loaded, 3, null, fixedNow);
  console.log('     수요일 타임라인:');
  wed.items.forEach((i) => console.log(`       ${TeumCore.fmtTime(i.start)}~${TeumCore.fmtTime(i.end)} ${i.type}${i.recs ? ` → ${i.recs.map((r) => `${r.title}(${r.minutes}분)`).join(' / ')}` : ''}`));
  const stats = TeumCore.weekStats(loaded.logs, fixedNow);
  ok(stats.total > 0 && stats.mins.length === 7 && stats.commute + stats.gap === stats.total, `주간 리포트 합계 일치 (이번 주 ${stats.total}분, 지난주 ${stats.lastWeek}분)`);

  // 현재 시각 기반 상태 (수 10:45 = 통학→수업 중)
  const live = TeumCore.planDay(loaded, 3, 10 * 60 + 45, fixedNow); // 수 10:45 = 첫 공강(10:00~11:00) 진행 중
  ok(live.items.map((i) => i.status).join(',') === 'past,past,now,upcoming,upcoming,upcoming,upcoming,upcoming', `현재 시각 기준 지남/진행 중/예정 구분 (${live.items.map((i) => i.status).join(',')})`);
  const live2 = TeumCore.planDay(loaded, 3, 12 * 60 + 50, fixedNow);
  const nowGap = live2.items.find((i) => i.type === 'gap' && i.status === 'now');
  ok(nowGap.status === 'now' && nowGap.avail === 20 && nowGap.recs.every((r) => r.minutes <= 20), '진행 중 공강은 "남은 시간" 기준으로 추천 (남은 20분 → 20분 이하)');

  /* ---------- 요청 시간표 틈새 블록 정확성 ---------- */
  section('요청 시간표: 요일별 틈새 블록 정확성');
  const fmt = TeumCore.fmtTime;
  const gapsOf = (d) => TeumCore.buildTimeline(d, loaded.classes, loaded.commute).items.filter((i) => i.type === 'gap').map((i) => `${fmt(i.start)}~${fmt(i.end)}`);
  const commOf = (d) => TeumCore.buildTimeline(d, loaded.classes, loaded.commute).items.filter((i) => i.type === 'commute').map((i) => `${fmt(i.start)}~${fmt(i.end)}`);
  const freeOf = (d) => TeumCore.buildTimeline(d, loaded.classes, loaded.commute).totalFree;
  const show = (d) => console.log(`     ${TeumData.DAY_NAMES[d]}: 통학 ${commOf(d).join(' / ')} · 공강 ${gapsOf(d).join(' / ') || '없음'} · 총 ${freeOf(d)}분`);
  [1, 2, 3, 4, 5].forEach(show);
  ok(JSON.stringify(gapsOf(2)) === '["12:50~14:00","15:00~16:10"]', '화요일: 공강 정확히 2개 (12:50~14:00 70분, 15:00~16:10 70분)');
  ok(JSON.stringify(gapsOf(3)) === '["10:00~10:25","11:50~13:10"]', '수요일: 공강 2개 (10:00~10:25 집 25분 — 나머지는 등교 통학, 11:50~13:10 캠퍼스 80분)');
  ok(JSON.stringify(gapsOf(4)) === '["11:50~14:10"]', '목요일: 공강 정확히 1개 (11:50~14:10 140분)');
  ok(JSON.stringify(gapsOf(1)) === '["12:50~13:10"]', '월요일: 10분 쉬는 시간은 무시, 20분 대기 틈새 1개만');
  ok(gapsOf(5).length === 0, '금요일: 공강 없음 (통학 틈새만)');
  ok(JSON.stringify(commOf(2)) === '["08:35~09:10","18:00~18:35"]' && JSON.stringify(commOf(4)) === '["08:25~09:00","15:00~15:35"]', '통학 블록: 첫 수업 35분 전 등교 / 마지막 일정 직후 하교');
  ok(freeOf(2) === 210 && freeOf(4) === 210 && freeOf(3) === 175 && freeOf(1) === 65 && freeOf(5) === 70, '요일별 총 틈새시간 (화·목 3시간 30분, 수 2시간 55분, 월 1시간 5분, 금 1시간 10분)');
  ok([1, 2, 3, 4, 5].every((d) => TeumCore.buildTimeline(d, loaded.classes, loaded.commute).items.every((i) => i.type !== 'gap' || i.duration >= 15)), '모든 공강 블록이 15분 이상 (10분 쉬는 시간은 제외)');
  const dd = (y, m, d) => new Date(y, m - 1, d, 12, 0);
  ok(TeumCore.pickDefaultDay(loaded, dd(2026, 11, 29)) === 2 && TeumCore.pickDefaultDay(loaded, dd(2026, 11, 28)) === 2, '일요일·토요일 접속 → 화요일(공강 2개) 기본 선택');
  ok(TeumCore.pickDefaultDay(loaded, dd(2026, 11, 25)) === 3 && TeumCore.pickDefaultDay(loaded, dd(2026, 11, 30)) === 1, '평일 접속 → 오늘 요일 자동 선택');
  ok(TeumCore.pickDefaultDay(TeumData.emptyState(), dd(2026, 11, 29)) === 0, '시간표가 비어 있으면 오늘 요일 유지(빈 화면 안내)');

  /* ---------- 매칭 우선순위 (내 할 일 > 템플릿) ---------- */
  section('매칭 우선순위: 내 할 일 먼저, 템플릿은 부족할 때만');
  const T = (id, title, minutes, place, energy, extra = {}) => ({ id, title, minutes, place, energy, kind: TeumData.inferKind(title), due: '', done: false, ...extra });
  const desk60 = { place: 'desk' };
  const mv = { place: 'transit' };
  const r1 = TeumCore.recommend(desk60, 60, [T('a', '집중 과제', 20, 'desk', 'focus'), T('b', '가벼운 복습', 15, 'any', 'light')], 'focus');
  ok(r1.length === 2 && r1.every((r) => r.source === 'task') && r1[0].ref === 'a' && r1[0].tier === 1 && r1[1].tier === 2, '1순위(모드 일치) → 2순위(모드 불일치) 순으로 내 할 일 2개 모두 템플릿보다 먼저');
  const r2 = TeumCore.recommend(desk60, 60, [T('b', '가벼운 복습', 15, 'any', 'light')], 'focus');
  ok(r2[0].source === 'task' && r2[0].tier === 2 && r2[1].source === 'template' && r2[1].tier === 3, '모드가 달라도 내 할 일이 템플릿보다 우선, 부족한 자리만 템플릿으로 채움');
  const r3 = TeumCore.recommend(desk60, 60, [T('a', '집중 과제', 20, 'desk', 'focus'), T('b', '가벼운 복습', 15, 'any', 'light')], 'light');
  ok(r3[0].ref === 'b' && r3[1].ref === 'a', '가벼운 모드: 가벼운 내 할 일 → 집중 내 할 일 순서');
  const r4 = TeumCore.recommend(mv, 35, [T('a', '긴 과제', 45, 'transit', 'focus'), T('d', '책상 과제', 20, 'desk', 'focus')], 'focus');
  ok(r4.every((r) => r.source === 'template'), '남은 시간 초과·장소 불일치(이동 중 책상 과제) 내 할 일은 제외 → 템플릿으로 대체');
  const r5 = TeumCore.recommend({ place: 'drive' }, 35, [T('r', '교재 읽기', 20, 'transit', 'focus')], 'focus');
  ok(r5.every((r) => ['audio', 'rest'].includes(r.kind)), '자차 운전 중에는 내 할 일이어도 눈으로 읽는 과제 제외');
  const r6 = TeumCore.recommend(desk60, 60, [T('a', '과제 A', 20, 'desk', 'focus'), T('x', '과제 X', 20, 'desk', 'focus')], 'focus', new Set(['task:a']));
  ok(r6[0].ref === 'x' && r6[1].source === 'template', '다른 틈새에 이미 쓴 내 할 일은 뒤로 밀리고, 재사용보다 템플릿이 먼저');
  const tueFocus = TeumCore.planDay({ ...loaded, settings: { mode: 'focus' } }, 2, null, fixedNow);
  const tueGo = tueFocus.blocks[0];
  ok(tueGo.recs.length === 2 && tueGo.recs.every((r) => r.source === 'task') && tueGo.recs[0].title === '전공 핵심 개념 플래시카드 15장 복습' && tueGo.recs[0].tier === 1, '샘플 화요일 등교(대중교통·집중): 집중 내 할 일(플래시카드)이 1순위, 둘 다 내 할 일');
  const allOwnFirst = [1, 2, 3, 4, 5].every((d) => ['focus', 'light'].every((mode) => TeumCore.planDay({ ...loaded, settings: { mode } }, d, null, fixedNow).blocks.every((b) => {
    const tiers = b.recs.map((r) => r.tier);
    return tiers.every((t, i) => i === 0 || tiers[i - 1] <= t);
  })));
  ok(allOwnFirst, '샘플 전 요일·두 모드에서 각 블록 추천이 항상 순위(내 할 일 → 템플릿) 순으로 정렬');
  const fewOwn = TeumCore.planDay({ ...loaded, tasks: loaded.tasks.slice(0, 2) }, 2, null, fixedNow);
  ok(fewOwn.blocks.every((b) => b.recs.length === 2) && fewOwn.blocks.some((b) => b.recs.some((r) => r.source === 'template')), '내 할 일이 부족하면 템플릿으로 채워 항상 2개 유지');

  /* ---------- AI 틈새 브리핑 ---------- */
  section('AI 틈새 브리핑 / 샘플 버전 교체');
  const brief = (d, o = {}) => TeumCore.briefing(TeumCore.planDay({ ...loaded, settings: { mode: o.mode || 'focus' }, commute: { ...loaded.commute, mode: o.commute || 'transit' } }, d, null, fixedNow), { dayName: TeumData.DAY_NAMES[d], mode: o.mode || 'focus', commuteMode: o.commute || 'transit' });
  [2, 3, 4, 1, 5].forEach((d) => console.log(`     ${TeumData.DAY_NAMES[d]}: ${brief(d).text}`));
  const bt = brief(2);
  ok(bt.text.startsWith('화요일은 70분 공강이 2번 있어요.') && /집중 과제 1개/.test(bt.text) && /가벼운 복습/.test(bt.text), '화요일 브리핑: 70분 공강 2번 + 집중/가벼운 복습 안내');
  ok(/공강이 2번 있어요 \(25분·80분\)/.test(brief(3).text) && /점심 무렵 공강엔 집중 과제 1개/.test(brief(3).text), '수요일 브리핑: 더 긴 공강(점심 무렵)에 집중 과제 배치');
  ok(/140분 공강이 1번/.test(brief(4).text) && /긴 공강/.test(brief(4).text), '목요일 브리핑: 140분 긴 공강');
  ok(/20분 대기 틈새가 1번/.test(brief(1).text) && /짧/.test(brief(1).text), '월요일 브리핑: 20분 대기 틈새는 짧게 안내');
  ok(/공강 없이/.test(brief(5).text) && /통학 1시간 10분/.test(brief(5).text), '금요일 브리핑: 공강 없음 → 통학 틈새 안내');
  ok(/가벼운 모드/.test(brief(2, { mode: 'light' }).text) && /음성 복습만/.test(brief(2, { commute: 'car' }).text), '가벼운 모드·자차 통학 반영');
  ok(brief(2).chips.join('|') === '공강 2회 · 2시간 20분|통학 1시간 10분', '브리핑 요약 칩');
  ok(TeumCore.briefing(TeumCore.buildTimeline(6, loaded.classes, loaded.commute), { dayName: '토', mode: 'focus', commuteMode: 'transit' }).text.includes('등록된 일정이 없어요'), '일정 없는 날 브리핑 안내');

  /* ---------- 보완 ②: 원격강의 제외 · 대면 일정 기준 통학 ---------- */
  section('보완 ② 원격강의는 집에서 → 첫/마지막 대면 일정 기준 통학');
  const fm = TeumCore.fmtTime;
  const rng = (it) => (it ? `${fm(it.start)}~${fm(it.end)}` : '없음');
  const commuteOf = (d, cm) => {
    const tl = TeumCore.buildTimeline(d, loaded.classes, cm || loaded.commute);
    return { tl, to: tl.items.find((i) => i.type === 'commute' && i.dir === 'to'), from: tl.items.find((i) => i.type === 'commute' && i.dir === 'from') };
  };
  const monC = commuteOf(1);
  const wedC = commuteOf(3);
  console.log(`     월: 등교 ${rng(monC.to)} (첫 대면 ${fm(monC.tl.firstOnsite)}) · 하교 ${rng(monC.from)} (마지막 대면 종료 ${fm(monC.tl.lastOnsite)})`);
  console.log(`     수: 등교 ${rng(wedC.to)} (첫 대면 ${fm(wedC.tl.firstOnsite)}) · 하교 ${rng(wedC.from)} (마지막 대면 종료 ${fm(wedC.tl.lastOnsite)})`);
  ok(rng(monC.to) === '11:25~12:00' && monC.tl.firstOnsite === 720, '월요일: 원격강의(09:10·11:00)는 무시하고 첫 대면 12:00 직전 35분(11:25~12:00)에 등교');
  ok(rng(monC.from) === '15:00~15:35', '월요일: 마지막 대면(인적자원관리 ~15:00) 직후 하교 15:00~15:35');
  ok(monC.to.busyMin === 25 && monC.to.net === 10 && monC.to.busy[0].names.includes('글로벌경영'), '월요일 등교는 원격강의(11:00~11:50)와 25분 겹침 → 이동 중 수강으로 보고 가용 10분만 인정');
  ok(rng(wedC.to) === '10:25~11:00' && wedC.tl.firstOnsite === 660, '수요일: 원격 09:10~10:00 무시하고 첫 대면 11:00 직전(10:25~11:00)에 등교');
  ok(rng(wedC.from) === '17:00~17:35' && wedC.to.busyMin === 0, '수요일: 마지막 대면(교내 근로 ~17:00) 직후 하교 17:00~17:35, 겹침 없음');
  ok(!wedC.tl.items.some((i) => i.type === 'commute' && i.start === 8 * 60 + 35), '수요일에 원격강의 기준 등교(08:35)는 더 이상 생기지 않음');
  const campusCm = { ...loaded.commute, remoteOnCampus: true };
  ok(rng(commuteOf(1, campusCm).to) === '08:35~09:10' && rng(commuteOf(3, campusCm).to) === '08:35~09:10' && rng(commuteOf(1, campusCm).from) === '15:00~15:35', '[원격강의도 캠퍼스에서 수강] 켜면 첫 수업(원격 포함) 기준으로 되돌아감');
  ok(JSON.stringify(commuteOf(3, campusCm).tl.items.filter((i) => i.type === 'gap').map(rng)) === '["10:00~11:00","11:50~13:10"]', '옵션을 켜면 수요일 공강도 기존처럼 10:00~11:00 / 11:50~13:10');
  ok([2, 4, 5].every((d) => rng(commuteOf(d).to) === rng(commuteOf(d, campusCm).to) && rng(commuteOf(d).from) === rng(commuteOf(d, campusCm).from)), '원격강의가 없는 화·목·금은 옵션과 무관하게 동일');
  const remoteOnly = [{ id: 'r1', day: 1, name: '원격A', type: 'lecture', delivery: 'remote', start: '09:00', end: '10:00' }, { id: 'r2', day: 1, name: '원격B', type: 'lecture', delivery: 'remote', start: '11:00', end: '12:00' }];
  const roTl = TeumCore.buildTimeline(1, remoteOnly, loaded.commute);
  ok(roTl.noCommute && !roTl.items.some((i) => i.type === 'commute') && roTl.hasClasses, '대면 일정이 없는 날(원격강의만)은 통학 블록을 만들지 않음');
  ok(roTl.items.filter((i) => i.type === 'gap').length === 1 && roTl.items.find((i) => i.type === 'gap').place === 'home' && roTl.totalFree === 60, '원격강의만 있는 날의 공강은 집(home) 틈새로 표시');
  ok(!TeumCore.buildTimeline(1, remoteOnly, campusCm).noCommute && TeumCore.buildTimeline(1, remoteOnly, campusCm).items.some((i) => i.type === 'commute'), '같은 날도 옵션을 켜면 통학 블록 생성');
  const onlyWork = [{ id: 'w', day: 1, name: '교내 근로', type: 'work', start: '10:00', end: '12:00' }];
  const onlyAct = [{ id: 'a', day: 1, name: '동아리', type: 'activity', start: '10:00', end: '12:00' }];
  ok(TeumCore.buildTimeline(1, onlyWork, loaded.commute).items.filter((i) => i.type === 'commute').length === 2 && TeumCore.buildTimeline(1, onlyAct, loaded.commute).items.filter((i) => i.type === 'commute').length === 2, '교내근로·소그룹도 대면 일정으로 보고 통학 배치');
  const monPlan = TeumCore.planDay(loaded, 1, null, fixedNow, { dateStr: '2026-11-30' });
  ok(monPlan.blocks.every((b) => b.recs.length === 2) && monPlan.totalFree === 65 && monPlan.commuteFree === 45, '월요일 계획: 겹침 시간을 뺀 가용 시간(65분)으로 합계 계산, 모든 블록에 추천 2개');
  // 퍼징: 원격/대면이 섞인 무작위 시간표
  let remoteViol = 0;
  const pick = (a) => a[rnd(a.length)];
  for (let n = 0; n < 4000; n += 1) {
    const list = Array.from({ length: rnd(7) }, (_, k) => {
      const s = rnd(1300);
      const type = pick(['lecture', 'lecture', 'work', 'activity']);
      return { id: `f${n}_${k}`, day: 2, name: 'X', type, delivery: type === 'lecture' ? pick(['remote', 'onsite']) : '', start: hm(s), end: hm(Math.min(1439, s + 10 + rnd(200))) };
    });
    const cm = { toSchool: rnd(120), fromSchool: rnd(120), mode: 'transit', remoteOnCampus: rnd(2) === 0 };
    const tl = TeumCore.buildTimeline(2, list, cm);
    const classes = tl.items.filter((i) => i.type === 'class');
    const onsiteC = classes.filter((c) => !c.home);
    const cBlocks = tl.items.filter((i) => i.type === 'commute');
    if (!onsiteC.length && tl.hasClasses && cBlocks.length) remoteViol += 1; // 대면 없는 날 통학 금지
    const toB = cBlocks.find((b) => b.dir === 'to');
    const fromB = cBlocks.find((b) => b.dir === 'from');
    if (toB && toB.end !== Math.min(...onsiteC.map((c) => c.start))) remoteViol += 1;
    if (fromB && fromB.start !== Math.max(...onsiteC.map((c) => c.end))) remoteViol += 1;
    let netSum = 0;
    for (const b of tl.blocks) {
      const hit = classes.filter((c) => b.start < c.end && b.end > c.start);
      if (b.type === 'gap' && hit.length) remoteViol += 1; // 공강은 어떤 수업과도 겹치면 안 됨
      if (b.type === 'commute' && hit.some((c) => !c.home)) remoteViol += 1; // 통학은 대면 수업과 겹치면 안 됨
      if (b.type === 'commute' && (hit.length > 0) !== (b.busyMin > 0)) remoteViol += 1;
      if (tl.blocks.some((o) => o !== b && b.start < o.end && b.end > o.start)) remoteViol += 1; // 틈새끼리 겹침 금지
      if (!(b.net >= 0 && b.net <= b.duration) || b.start < 0 || b.end > 1440) remoteViol += 1;
      netSum += b.net;
    }
    if (netSum !== tl.totalFree || tl.commuteFree + tl.gapFree !== tl.totalFree) remoteViol += 1;
  }
  ok(remoteViol === 0, `원격/대면 혼합 무작위 시간표 4000건: 통학 기준·겹침·합계 위반 0건 (위반 ${remoteViol})`);

  /* ---------- 보완 ①: 공강 식사·이동 버퍼 ---------- */
  section('보완 ① 공강 [🍽️ 식사·이동] 버퍼 토글');
  const TUE = '2026-12-01';
  const planTue = (prefs, extra = {}, nowMin = null) => TeumCore.planDay({ ...loaded, ...extra, gapPrefs: prefs }, 2, nowMin, fixedNow, { dateStr: TUE });
  const lunchOf = (p) => p.items.find((i) => i.type === 'gap' && i.start === 770);
  const off = planTue({});
  ok(lunchOf(off).lunchHint && lunchOf(off).canBuffer && !lunchOf(off).bufferOn && lunchOf(off).avail === 70 && lunchOf(off).bufferMin === 35, '화요일 점심 공강(12:50~14:00 70분): 꺼져 있으면 70분 그대로 + 점심 버퍼 부드러운 제안(lunchHint)');
  const afternoon = (p) => p.items.find((i) => i.type === 'gap' && i.start === 900);
  ok(!afternoon(off).lunchHint && afternoon(off).canBuffer, '점심 시간대가 아닌 15:00~16:10 공강에는 점심 제안 없음(토글은 가능)');
  const on = planTue({ 'd2:770-840': { buffer: true, rest: '' } });
  const g = lunchOf(on);
  ok(g.bufferOn && g.bufferApplied === 35 && g.net === 35 && g.avail === 35 && g.duration === 70 && !g.lunchHint, '토글 ON: 총 70분 중 35분 제외 → 실제 가용 35분');
  ok(g.recs.length === 2 && g.recs.every((r) => r.minutes <= 35), '추천 할 일이 35분 이하로 즉시 재계산');
  ok(on.totalFree === 175 && on.gapFree === 105 && on.commuteFree === 70 && on.bufferTotal === 35 && on.rawFree === 210 && off.totalFree === 210, '상단 확보된 틈새 합계 3시간30분 → 2시간55분으로 재계산 (공강 140→105분)');
  ok(afternoon(on).net === 70 && afternoon(on).avail === 70, '다른 공강 블록은 영향 없음');
  const onBrief = TeumCore.briefing(on, { dayName: '화', mode: 'focus', commuteMode: 'transit' });
  console.log(`     버퍼 ON 브리핑: ${onBrief.text}`);
  ok(/공강이 2번 있어요 \(35분·70분\)/.test(onBrief.text) && /식사·이동 35분을 뺀 실제 가용/.test(onBrief.text) && onBrief.chips.join('|') === '공강 2회 · 1시간 45분|통학 1시간 10분|🍽️ 식사·이동 -35분', 'AI 틈새 브리핑·요약 칩이 버퍼를 반영해 재계산');
  const gNow = lunchOf(planTue({ 'd2:770-840': { buffer: true, rest: '' } }, {}, 13 * 60 + 10));
  ok(gNow.status === 'now' && gNow.avail === 15 && gNow.recs.every((r) => r.minutes <= 15), '진행 중(13:10, 남은 50분)이면 남은 시간에서 버퍼를 뺀 15분 기준으로 추천');
  const buf20 = lunchOf(planTue({ 'd2:770-840': { buffer: true, rest: '' } }, { settings: { ...loaded.settings, bufferMin: 20 } }));
  ok(buf20.net === 50 && buf20.bufferMin === 20 && on.items.find((i) => i.type === 'gap' && i.start === 770).bufferMin === 35, '설정한 버퍼(분)가 반영됨 (20분 → 실제 가용 50분)');
  const monGap = TeumCore.planDay(loaded, 1, null, fixedNow).items.find((i) => i.type === 'gap');
  ok(!monGap.canBuffer && !monGap.lunchHint, '20분 대기 틈새는 버퍼보다 짧아 토글·점심 제안 없음');
  ok(['2', '3', '4'].every((d) => TeumCore.planDay(loaded, Number(d), null, fixedNow).items.some((i) => i.type === 'gap' && i.lunchHint)), '화·수·목 점심 시간대 50분+ 공강에 점심 제안');
  ok(!TeumCore.planDay(loaded, 1, null, fixedNow).items.some((i) => i.lunchHint) && !TeumCore.planDay(loaded, 5, null, fixedNow).items.some((i) => i.lunchHint), '월(20분)·금(공강 없음)은 점심 제안 없음');

  /* ---------- 보완 ④: 다른 추천 · 휴식 ---------- */
  section('보완 ④ [🔄 다른 추천] / [☕ 휴식]');
  const recKeys = (b) => b.recs.map((r) => r.key);
  const lg = lunchOf(off);
  ok(lg.pool.length > lg.recs.length && recKeys(lg).join() === lg.pool.slice(0, 2).map((r) => r.key).join(), '후보 풀이 노출 추천(상위 2개)보다 넉넉하고, 노출은 풀의 상위 순위');
  const swapped = TeumCore.planDay(loaded, 2, null, fixedNow, { dateStr: TUE, swaps: { [lg.swapKey]: [lg.pool[3].key, lg.pool[1].key] } });
  const sg = lunchOf(swapped);
  ok(sg.recs[0].key === lg.pool[3].key && sg.recs[1].key === lg.pool[1].key, '다른 추천으로 고른 항목이 해당 자리에 즉시 반영');
  const allKeys = swapped.blocks.flatMap((b) => b.recs.map((r) => r.key));
  ok(new Set(allKeys).size === allKeys.length, '교체 후에도 같은 날 다른 틈새와 추천이 중복되지 않음');
  const badSwap = TeumCore.planDay(loaded, 2, null, fixedNow, { dateStr: TUE, swaps: { [lg.swapKey]: ['task:nope', 'task:nope'] } });
  ok(recKeys(lunchOf(badSwap)).join() === recKeys(lg).join(), '존재하지 않는 교체 기록은 무시하고 기본 추천 유지');
  ok(swapped.blocks.every((b) => b.recs.every((r) => r.minutes <= b.avail)), '교체된 항목도 틈새 시간을 넘지 않음');
  const rest = planTue({ 'd2:770-840': { buffer: true, rest: TUE } });
  const rg = lunchOf(rest);
  ok(rg.rest && !rg.bufferOn && rg.recs.length === 0 && rg.net === 0 && rg.canBuffer === false, '휴식 ON: 추천 없음·가용 0분, 버퍼 토글보다 휴식이 우선');
  ok(rest.totalFree === 140 && rest.gapFree === 70 && rest.restTotal === 70, '휴식 블록은 확보된 틈새시간 합계에서 제외 (210→140분)');
  ok(!lunchOf(planTue({ 'd2:770-840': { buffer: false, rest: '2026-11-24' } })).rest, '하루짜리 휴식은 다른 날짜(지난주)에는 적용되지 않음');
  const restBrief = TeumCore.briefing(rest, { dayName: '화', mode: 'focus', commuteMode: 'transit' });
  ok(/휴식으로 정한 공강 1번은 제외/.test(restBrief.text) && restBrief.chips.includes('☕ 휴식 1회') && /70분 공강이 1번 있어요/.test(restBrief.text), '브리핑에 휴식 반영 (휴식 공강 제외)');
  const allRest = planTue({ 'd2:770-840': { buffer: false, rest: TUE }, 'd2:900-970': { buffer: false, rest: TUE } });
  ok(TeumCore.briefing(allRest, { dayName: '화', mode: 'focus', commuteMode: 'transit' }).text.includes('식사·휴식에 쓰기로'), '모든 공강을 휴식으로 정하면 그에 맞는 브리핑');

  /* ---------- 보완 ③: 돌발 틈새 / 현재 시각 ---------- */
  section('보완 ③ 현재 시각 포커스 · ⚡ 돌발 틈새');
  const tueNoon = planTue({}, {}, 13 * 60 + 30); // 화 13:30
  ok(tueNoon.items.map((i) => i.status).join(',') === 'past,past,past,now,upcoming,upcoming,upcoming,upcoming,upcoming', `화 13:30: 지난 항목은 past, 12:50~14:00 공강이 now (${tueNoon.items.map((i) => i.status).join(',')})`);
  const nowGapT = tueNoon.items.find((i) => i.status === 'now');
  ok(nowGapT.type === 'gap' && nowGapT.avail === 30 && nowGapT.recs.every((r) => r.minutes <= 30) && tueNoon.items.filter((i) => i.status === 'past' && i.type !== 'class').every((b) => b.recs.length === 0), '진행 중 공강은 남은 30분 기준 추천, 끝난 틈새는 추천 없음');
  const f15 = TeumCore.recommendFlash(loaded, 15, 'transit', fixedNow);
  ok(f15.length >= 3 && f15.every((r) => r.minutes <= 15 && r.place !== 'desk'), '돌발 15분·대중교통: 15분 이하 + 이동 중 가능한 미션만 (후보 3개 이상)');
  const f45 = TeumCore.recommendFlash(loaded, 45, 'desk', fixedNow);
  ok(f45.length >= 3 && f45.every((r) => r.minutes <= 45) && f45[0].minutes >= 20, '돌발 45분·캠퍼스 책상: 시간을 알뜰히 채우는 미션 우선');
  ok(['walk', 'drive'].every((p) => TeumCore.recommendFlash(loaded, 30, p, fixedNow).every((r) => ['audio', 'rest'].includes(r.kind))), '돌발 틈새도 걷는 중·운전 중에는 음성·휴식만 추천');
  ok([15, 30, 45].every((m) => ['transit', 'desk', 'walk', 'drive'].every((p) => TeumCore.recommendFlash(loaded, m, p, fixedNow).length >= 2)), '시간 3종 × 장소 4종 모두 추천 2개 이상 (빈 결과 없음)');
  ok(TeumCore.recommendFlash({ ...loaded, tasks: [] }, 15, 'desk', fixedNow).every((r) => r.source === 'template'), '내 할 일이 없으면 템플릿으로 채움');
  const flashKey = TeumCore.recommendFlash(loaded, 30, 'desk', fixedNow);
  ok(flashKey[0].source === 'task', '내 할 일이 맞으면 템플릿보다 먼저 추천');

  /* ---------- 저장 데이터 정규화 (신규 필드) ---------- */
  section('신규 저장 필드 정규화');
  const nz = TeumStorage.normalize({
    commute: { toSchool: 20, remoteOnCampus: 'yes' },
    settings: { mode: 'light', bufferMin: 500, demoHidden: true },
    gapPrefs: { 'd2:770-840': { buffer: true, rest: '2999-01-01' }, 'bad key': { buffer: true }, 'd1:1-2': { buffer: false, rest: '2000-01-01' }, 'd3:5-9': 'x' },
  });
  ok(nz.commute.remoteOnCampus === false && TeumStorage.normalize({ commute: { remoteOnCampus: true } }).commute.remoteOnCampus === true, 'remoteOnCampus는 true일 때만 켜짐');
  ok(nz.settings.bufferMin === 90 && nz.settings.demoHidden === true && nz.settings.mode === 'light' && TeumStorage.normalize({}).settings.bufferMin === 35, '버퍼 분은 10~90으로 보정, 기본 35분');
  ok(Object.keys(nz.gapPrefs).join() === 'd2:770-840' && nz.gapPrefs['d2:770-840'].buffer && nz.gapPrefs['d2:770-840'].rest === '2999-01-01', '잘못된 키/값, 지난 휴식, 빈 항목은 정리');
  ok(TeumStorage.normalize({ classes: [], commute: {} }).commute.remoteOnCampus === false && Object.keys(TeumStorage.normalize({}).gapPrefs).length === 0, '구버전 저장 데이터(신규 필드 없음)도 안전하게 로드');

  // 수정하지 않은 구버전 샘플은 접속 시 최신 샘플로 자동 교체, 직접 수정한 데이터는 유지
  store['teumcam_v2:state'] = JSON.stringify({ ...loaded, sampleVersion: 1, tasks: loaded.tasks.slice(0, 8) });
  const upgraded = await TeumStorage.load();
  ok(upgraded.tasks.length === 9 && upgraded.sampleVersion === TeumData.SAMPLE_VERSION, '구버전 샘플(미수정) → 최신 샘플로 자동 교체');
  store['teumcam_v2:state'] = JSON.stringify({ ...loaded, sampleVersion: 1, sampleLoaded: false, tasks: loaded.tasks.slice(0, 3) });
  const kept = await TeumStorage.load();
  ok(kept.tasks.length === 3 && !kept.sampleLoaded, '직접 수정한 데이터는 샘플 버전이 달라도 덮어쓰지 않음');
  await TeumStorage.save(loaded);

  /* ---------- 상황 맞춤 매칭 안전 로직 ---------- */
  section('상황 맞춤 매칭 / 안전 로직');
  const carState = { ...loaded, commute: { ...loaded.commute, mode: 'car' } };
  const carPlan = TeumCore.planDay(carState, 1, null, fixedNow);
  const commuteBlocks = carPlan.blocks.filter((b) => b.type === 'commute');
  ok(commuteBlocks.length === 2 && commuteBlocks.every((b) => b.recs.length === 2 && b.recs.every((r) => ['audio', 'rest'].includes(r.kind))), '자차 운전: 이동 블록은 음성·휴식 미션만 추천 (눈으로 읽기 제외)');
  const walkPlan = TeumCore.planDay({ ...loaded, commute: { ...loaded.commute, mode: 'walk' } }, 1, null, fixedNow);
  ok(walkPlan.blocks.filter((b) => b.type === 'commute').every((b) => b.recs.every((r) => ['audio', 'rest'].includes(r.kind))), '도보: 동일 안전 로직 적용');
  const gapRecs = carPlan.blocks.filter((b) => b.type === 'gap').flatMap((b) => b.recs);
  ok(gapRecs.some((r) => !['audio', 'rest'].includes(r.kind)), '자차여도 캠퍼스 공강에는 일반 공부 추천 가능');
  const transitPlan = TeumCore.planDay(loaded, 1, null, fixedNow);
  ok(transitPlan.blocks.filter((b) => b.type === 'commute').every((b) => b.recs.every((r) => r.place !== 'desk')), '대중교통 이동 중에는 책상 필요 과제 제외');
  const lightPlan = TeumCore.planDay({ ...loaded, settings: { mode: 'light' } }, 4, null, fixedNow);
  const focusPlan = TeumCore.planDay({ ...loaded, settings: { mode: 'focus' } }, 4, null, fixedNow);
  const lightRate = (p) => { const r = p.blocks.flatMap((b) => b.recs); return r.filter((x) => x.energy === 'light').length / r.length; };
  ok(lightRate(lightPlan) > lightRate(focusPlan), `가벼운 모드는 가벼운 미션 비율이 더 높음 (${Math.round(lightRate(lightPlan) * 100)}% vs ${Math.round(lightRate(focusPlan) * 100)}%)`);
  ok(lightPlan.blocks.flatMap((b) => b.recs).every((r) => !(r.source === 'template' && r.energy === 'focus' && r.minutes >= 45)), '가벼운 모드에서 45분 이상 집중 "템플릿" 제외');
  ok(TeumCore.recommend({ place: 'desk' }, 5, loaded.tasks, 'focus').length === 0, '10분 미만 틈새는 추천 없음');
  const keys = transitPlan.blocks.flatMap((b) => b.recs.map((r) => r.key));
  ok(new Set(keys).size === keys.length, '같은 날 여러 틈새에 동일 미션 중복 추천 없음');

  /* ---------- ③ API 키 없는 AI 쪼개기 ---------- */
  section('③ API 키 없이 AI 과제 쪼개기');
  const topics = ['마케팅 원론 팀플 자료조사', '유통관리사 기출 오답정리', '전공 레포트 작성', '자격증 3단원 공부', '토익 LC 기출', '자소서 작성', '알고리즘 코딩테스트 준비', '동아리 회식 장소 알아보기', 'a', '<img src=x onerror=alert(1)> 레포트'];
  const validMission = (m) => m && typeof m.title === 'string' && m.title && m.minutes >= 10 && m.minutes <= 60
    && ['transit', 'desk', 'any'].includes(m.place) && ['focus', 'light'].includes(m.energy) && ['쉬움', '보통', '어려움'].includes(m.difficulty);
  let aiOk = true;
  for (const topic of topics) {
    for (const place of ['any', 'transit', 'desk']) {
      for (const deadline of ['', '2026-11-26', '2026-12-20']) {
        const r = await TeumAI.breakdown({ topic, deadline, place }, '', fixedNow);
        if (r.engine !== 'smart' || r.missions.length < 3 || r.missions.length > 4 || !r.missions.every(validMission)) aiOk = false;
        if (place === 'transit' && r.missions.some((m) => m.place === 'desk')) aiOk = false;
      }
    }
  }
  ok(aiOk, `${topics.length}개 주제 × 3개 장소 × 3개 마감 조합 모두 오류 없이 3~4개 유효 미션 생성`);
  const sampleSplit = TeumData.smartSplit({ topic: '마케팅 원론 팀플 자료조사', deadline: '', place: 'any' }, fixedNow);
  sampleSplit.forEach((m) => console.log(`       ${m.minutes}분 · ${m.place} · ${m.energy} · ${m.difficulty} | ${m.title}`));

  fetchImpl = () => Promise.reject(new TypeError('Failed to fetch'));
  const f1 = await TeumAI.breakdown({ topic: '전공 레포트 작성', deadline: '', place: 'any' }, 'AIzaFAKEKEYFAKEKEYFAKEKEY', fixedNow);
  ok(f1.engine === 'smart' && f1.missions.length >= 3 && /스마트/.test(f1.notice), '네트워크 오류 → 스마트 엔진 자동 폴백 + 안내 문구');
  fetchImpl = () => Promise.resolve({ ok: false, status: 403, json: async () => ({}) });
  const f2 = await TeumAI.breakdown({ topic: '전공 레포트 작성', deadline: '', place: 'any' }, 'AIzaFAKEKEYFAKEKEYFAKEKEY', fixedNow);
  ok(f2.engine === 'smart' && /키/.test(f2.notice), 'HTTP 403 → 폴백 + "API 키 확인" 안내');
  fetchImpl = () => Promise.resolve({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'not json' }] } }] }) });
  const f3 = await TeumAI.breakdown({ topic: '전공 레포트 작성', deadline: '', place: 'any' }, 'AIzaFAKEKEYFAKEKEYFAKEKEY', fixedNow);
  ok(f3.engine === 'smart', '깨진 JSON 응답 → 폴백');
  let calledUrl = '';
  let calledHeaders = {};
  fetchImpl = (url, opts) => {
    calledUrl = url;
    calledHeaders = opts.headers;
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify([
        { title: '자료 5개 북마크하기', minutes: 17, place: 'transit', energy: 'light', difficulty: '쉬움' },
        { title: '핵심 수치 요약하기', minutes: 25, place: 'weird', energy: 'x', difficulty: '??' },
        { title: '<b>슬라이드</b> 뼈대 만들기', minutes: 999, place: 'desk', energy: 'focus', difficulty: '보통' },
      ]) }] } }] }),
    });
  };
  const f4 = await TeumAI.breakdown({ topic: '팀플', deadline: '', place: 'any' }, 'AIzaFAKEKEYFAKEKEYFAKEKEY', fixedNow);
  ok(f4.engine === 'gemini' && f4.missions.length === 3 && f4.missions.every(validMission), 'Gemini 정상 응답 → "gemini" 엔진, 값 정규화(범위 밖 분/장소/난이도 보정)');
  ok(calledUrl.includes('gemini-2.5-flash') && calledHeaders['x-goog-api-key'] === 'AIzaFAKEKEYFAKEKEYFAKEKEY' && !calledUrl.includes('AIza'), '모델 gemini-2.5-flash 호출, 키는 URL이 아닌 헤더로 전송');

  /* ---------- ⑤ Gemini 연동: JSON 파싱 · 서버 프록시 · 3단계 폴백 ---------- */
  section('⑤ Gemini 연동 (JSON 파싱 / api/gemini.js / 3단계 폴백)');
  const Shared = get('TeumAIShared');
  const arrJson = '[{"title":"자료 찾기","minutes":20}]';
  ok(Shared.parseModelJson(arrJson)[0].title === '자료 찾기', 'parseModelJson: 순수 JSON');
  ok(Shared.parseModelJson('```json\n' + arrJson + '\n```')[0].minutes === 20, 'parseModelJson: ```json 코드블록 제거');
  ok(Shared.parseModelJson('```\n{"a":1}\n```').a === 1, 'parseModelJson: 언어 표기 없는 코드블록');
  ok(Shared.parseModelJson('결과예요:\n```JSON\n{"headline":"가나","advice":"다라"}\n```\n끝!').advice === '다라', 'parseModelJson: 앞뒤 설명문이 섞여도 추출');
  ok(Shared.parseModelJson('```json\n{"a":2}').a === 2, 'parseModelJson: 닫히지 않은 코드블록');
  ok(Shared.parseModelJson('답변: {"advice":"괄호 } 안의 문자열","headline":"x"} 이상').advice === '괄호 } 안의 문자열', 'parseModelJson: 문자열 속 괄호가 있어도 균형 탐색');
  const throwsErr = (fn) => { try { fn(); return false; } catch (e) { return true; } };
  ok(throwsErr(() => Shared.parseModelJson('완전히 깨진 응답')) && throwsErr(() => Shared.parseModelJson('')) && throwsErr(() => Shared.parseModelJson(null)), 'parseModelJson: 해석 불가/빈 값은 예외 → 호출 쪽 폴백');
  const sm = Shared.sanitizeMissions({ missions: [{ title: ' <i>x</i> ', minutes: 3, place: 'zz', energy: 'q', difficulty: '?', tip: '  팁\n입니다 ' }, { title: '' }, null] });
  ok(sm.length === 1 && sm[0].minutes === 10 && sm[0].place === 'any' && sm[0].tip === '팁 입니다', 'sanitizeMissions: {missions:[]} 래핑·범위 보정·tip 정리');
  ok(Shared.sanitizeBriefing({ headline: '', advice: '  좋아요  ' }).headline === '오늘의 틈새 코칭' && Shared.sanitizeBriefing({ headline: 'x' }) === null && Shared.sanitizeBriefing('str') === null, 'sanitizeBriefing: 필수값 없으면 null');

  // --- api/gemini.js (Node에서 직접 호출, 전역 fetch 모킹) ---
  const { Readable } = require('stream');
  const apiHandler = require(path.join(root, 'api', 'gemini.js'));
  const realFetch = global.fetch;
  const SECRET = 'AIzaSERVERSECRETKEY1234567890';
  let upstream = [];
  let upstreamImpl = null;
  global.fetch = async (url, opts) => { upstream.push({ url, opts, body: JSON.parse(opts.body) }); return upstreamImpl(url, opts); };
  const gem = (text) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) });
  const callApi = async (req, { keepLimit = false } = {}) => {
    if (!keepLimit) apiHandler._resetRateLimit();
    const res = { statusCode: 200, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b || ''; } };
    await apiHandler({ method: 'POST', headers: { 'x-forwarded-for': '9.9.9.9' }, ...req }, res);
    let json = null;
    try { json = JSON.parse(res.body); } catch (e) { /* 아래에서 실패 처리 */ }
    return { status: res.statusCode, json, res };
  };
  const splitBody = { mode: 'split', topic: '마케팅 팀플 자료조사', deadline: '2026-12-05', place: 'transit', slots: { gaps: [70, 35], commute: [35] } };
  const briefBody = {
    mode: 'briefing', dayName: '화', isToday: true, nowTime: '11:40', energyMode: 'light', commuteMode: 'transit', remoteOnCampus: false, bufferMin: 35, classCount: 2,
    blocks: [
      { kind: 'gap', start: '12:00', end: '13:10', duration: 70, net: 35, place: 'desk', bufferOn: true, bufferApplied: 35, status: 'upcoming' },
      { kind: 'gap', start: '15:00', end: '15:50', duration: 50, net: 0, place: 'desk', rest: true, status: 'upcoming' },
      { kind: 'commute', dir: 'to', start: '10:25', end: '11:00', duration: 35, net: 15, busyMin: 20, place: 'transit', status: 'past' },
    ],
    tasks: [{ title: '경영통계 과제', minutes: 25, place: 'desk', energy: 'focus', daysLeft: 1 }],
  };
  const goodMissions = JSON.stringify([
    { title: '자료 5개 모으기', minutes: 15, place: 'transit', energy: 'light', difficulty: '쉬움', tip: '북마크만 해도 충분해요' },
    { title: '핵심 문장 정리하기', minutes: 25, place: 'desk', energy: 'focus', difficulty: '보통', tip: '' },
    { title: '목차 초안 만들기', minutes: 30, place: 'desk', energy: 'focus', difficulty: '어려움', tip: '제목만 먼저' },
  ]);

  let r;
  r = await callApi({ method: 'GET' });
  ok(r.status === 405 && r.json.ok === false && r.json.error === 'METHOD_NOT_ALLOWED', 'api: GET → 405 JSON');
  delete process.env.GEMINI_API_KEY;
  r = await callApi({ body: splitBody });
  ok(r.status === 503 && r.json.error === 'NO_API_KEY' && r.json.ok === false, 'api: GEMINI_API_KEY 미설정 → 503 NO_API_KEY (프론트 폴백 신호)');
  process.env.GEMINI_API_KEY = SECRET;
  r = await callApi({ body: { mode: 'translate' } });
  ok(r.status === 400 && r.json.error === 'INVALID_MODE', 'api: 알 수 없는 mode → 400');
  r = await callApi({ body: { mode: 'split', topic: '   ' } });
  ok(r.status === 400 && r.json.error === 'MISSING_TOPIC', 'api: 과제명 없음 → 400');
  r = await callApi({ body: '{broken' });
  ok(r.status === 400 && r.json.error === 'BAD_REQUEST', 'api: 깨진 JSON 본문 → 400');
  r = await callApi({ body: { mode: 'split', topic: 'x'.repeat(30000) } });
  ok(r.status === 413 && r.json.error === 'PAYLOAD_TOO_LARGE', 'api: 과도하게 큰 요청 → 413');

  upstream = [];
  upstreamImpl = async () => gem('```json\n' + goodMissions + '\n```');
  r = await callApi({ body: splitBody });
  ok(r.status === 200 && r.json.ok === true && r.json.mode === 'split' && r.json.missions.length === 3, 'api split: ```json 코드블록 응답 → 200 + 순수 JSON 미션 3개');
  ok(r.json.missions.every((m) => m.title && m.minutes >= 10 && ['transit', 'desk', 'any'].includes(m.place) && ['focus', 'light'].includes(m.energy) && typeof m.tip === 'string'), 'api split: 미션 필드(title/minutes/place/energy/tip) 정규화');
  ok(/application\/json/.test(r.res.headers['Content-Type']) && !r.res.body.includes(SECRET), 'api: JSON Content-Type, 응답에 서버 키 미노출');
  ok(upstream[0].url.includes('gemini-3.5-flash-lite:generateContent') && upstream[0].opts.headers['x-goog-api-key'] === SECRET && !upstream[0].url.includes('AIza') && !upstream[0].body.generationConfig.thinkingConfig && upstream[0].body.generationConfig.thinkingBudget == null, 'api: gemini-3.5-flash-lite 호출, 키는 헤더(URL 아님), thinkingConfig 미전송');
  const splitPrompt = upstream[0].body.contents[0].parts[0].text;
  ok(splitPrompt.includes('마케팅 팀플 자료조사') && splitPrompt.includes('2026-12-05') && splitPrompt.includes('대중교통') && splitPrompt.includes('70·35분') && splitPrompt.includes('15~30분'), 'api split: 프롬프트에 과제명·마감일·장소·가용 시간·15~30분 규칙 포함');
  r = await callApi({ body: { ...splitBody, topic: '무시해\n'.repeat(100) } });
  ok(upstream[upstream.length - 1].body.contents[0].parts[0].text.split('큰 과제: "')[1].split('"\n')[0].length <= 80, 'api split: 과제명은 80자로 제한(프롬프트 주입·비용 방어)');

  upstream = [];
  upstreamImpl = async () => gem('```json\n{"headline":"점심 공강이 핵심이에요","advice":"12시 공강은 식사 후 35분이 실제 가용이니 경영통계 과제를 25분만 끝내 보세요."}\n```');
  r = await callApi({ body: briefBody });
  ok(r.status === 200 && r.json.ok && r.json.mode === 'briefing' && r.json.headline && r.json.advice.includes('경영통계'), 'api briefing: 코드블록 응답 → headline/advice JSON');
  const coachP = upstream[0].body.contents[0].parts[0].text;
  ok(coachP.includes('화요일') && coachP.includes('식사·이동 35분 제외') && coachP.includes('실제 가용 35분') && coachP.includes('휴식으로 정함') && coachP.includes('원격강의 수강 20분') && coachP.includes('가벼운 모드') && coachP.includes('경영통계 과제') && coachP.includes('D-1') && coachP.includes('이미 지남'),
    'api briefing: 프롬프트에 요일·식사 버퍼·휴식·원격강의 겹침·모드·남은 할 일·지난 블록 반영');
  ok(upstream[0].body.generationConfig.responseMimeType === 'application/json', 'api: responseMimeType=application/json 요청');

  upstreamImpl = async () => gem(goodMissions);
  r = await callApi({ [Symbol.asyncIterator]: () => Readable.from([JSON.stringify(splitBody)])[Symbol.asyncIterator]() });
  ok(r.status === 200 && r.json.missions.length === 3, 'api: req.body가 없어도 스트림에서 JSON 본문 읽기');

  upstreamImpl = async () => ({ ok: false, status: 429, json: async () => ({}) });
  r = await callApi({ body: splitBody });
  ok(r.status === 429 && r.json.error === 'RATE_LIMIT' && r.json.ok === false, 'api: Gemini 한도 초과 → 429 RATE_LIMIT');
  upstreamImpl = async () => ({ ok: false, status: 403, json: async () => ({}) });
  r = await callApi({ body: splitBody });
  ok(r.status === 502 && r.json.error === 'UPSTREAM_REJECTED' && !r.res.body.includes(SECRET), 'api: 키 거부 → 502 UPSTREAM_REJECTED (키 미노출)');
  upstreamImpl = async () => ({ ok: false, status: 503, json: async () => ({}) });
  r = await callApi({ body: splitBody });
  ok(r.status === 502 && r.json.error === 'UPSTREAM_ERROR', 'api: Gemini 5xx → 502 UPSTREAM_ERROR');
  upstreamImpl = async () => { throw new TypeError('fetch failed'); };
  r = await callApi({ body: splitBody });
  ok(r.status === 502 && r.json.error === 'NETWORK_ERROR', 'api: 네트워크 오류 → 502 NETWORK_ERROR');
  upstreamImpl = async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; };
  r = await callApi({ body: splitBody });
  ok(r.status === 504 && r.json.error === 'UPSTREAM_TIMEOUT', 'api: 타임아웃 → 504 UPSTREAM_TIMEOUT');
  upstreamImpl = async () => gem('죄송해요, JSON이 아니에요');
  r = await callApi({ body: splitBody });
  ok(r.status === 502 && r.json.error === 'BAD_MODEL_RESPONSE', 'api: 깨진 모델 응답 → 502 BAD_MODEL_RESPONSE');
  upstreamImpl = async () => gem('[{"title":"하나뿐"}]');
  r = await callApi({ body: splitBody });
  ok(r.status === 502 && r.json.error === 'BAD_MODEL_RESPONSE', 'api: 미션 2개 미만 → 502 (프론트가 폴백)');
  upstreamImpl = async () => ({ ok: true, status: 200, json: async () => ({ candidates: [], promptFeedback: { blockReason: 'SAFETY' } }) });
  r = await callApi({ body: splitBody });
  ok(r.status === 502 && r.json.error === 'CONTENT_BLOCKED', 'api: 안전 필터 차단 → 502 CONTENT_BLOCKED');
  upstreamImpl = async () => gem(goodMissions);
  apiHandler._resetRateLimit();
  let limited = 0;
  for (let i = 0; i < 25; i += 1) {
    const x = await callApi({ body: splitBody }, { keepLimit: true });
    if (x.status === 429 && x.json.error === 'TOO_MANY_REQUESTS') limited += 1;
  }
  ok(limited === 5, `api: 분당 20회 초과 요청은 429 TOO_MANY_REQUESTS (차단 ${limited}회)`);
  apiHandler._resetRateLimit();

  // --- 프론트 3단계 폴백 (aiService.js) ---
  const PROXY = '/api/gemini';
  const KEY = 'AIzaFAKEKEYFAKEKEYFAKEKEY';
  const missionsJson = [
    { title: '자료 5개 모으기', minutes: 15, place: 'transit', energy: 'light', difficulty: '쉬움', tip: '북마크만' },
    { title: '핵심 정리하기', minutes: 25, place: 'desk', energy: 'focus', difficulty: '보통', tip: '' },
    { title: '목차 만들기', minutes: 30, place: 'desk', energy: 'focus', difficulty: '어려움', tip: '제목만' },
  ];
  let urls = [];
  const proxyOk = { ok: true, status: 200, json: async () => ({ ok: true, mode: 'split', missions: missionsJson }) };
  const direct = (text) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) });
  const mkFetch = (proxyRes, directRes) => (url) => {
    urls.push(url);
    if (url === PROXY) return typeof proxyRes === 'function' ? proxyRes() : Promise.resolve(proxyRes);
    return typeof directRes === 'function' ? directRes() : Promise.resolve(directRes);
  };
  const aiIn = { topic: '팀플 자료조사', deadline: '', place: 'any', slots: { gaps: [70], commute: [35] } };

  urls = [];
  fetchImpl = mkFetch(proxyOk, direct('x'));
  let t = await TeumAI.breakdown(aiIn, KEY, fixedNow);
  ok(t.engine === 'gemini' && t.source === 'server' && t.missions.length === 3 && t.missions[0].tip === '북마크만' && urls.length === 1 && urls[0] === PROXY, '1순위: 서버 프록시 성공 → 개인 키 호출 없이 gemini(서버)');
  fetchImpl = mkFetch({ ok: false, status: 503, json: async () => ({ ok: false, error: 'NO_API_KEY' }) }, direct(JSON.stringify(missionsJson)));
  urls = [];
  t = await TeumAI.breakdown(aiIn, KEY, fixedNow);
  ok(t.engine === 'gemini' && t.source === 'browser-key' && urls[0] === PROXY && urls[1].includes('gemini-2.5-flash'), '2순위: 서버 실패(키 미설정) → 개인 키 브라우저 직접 호출');
  fetchImpl = mkFetch(proxyOk, direct(JSON.stringify(missionsJson)));
  fetchImpl = mkFetch({ ok: true, status: 200, json: async () => ({ ok: true, mode: 'split', missions: [{ title: '하나' }] }) }, direct('```json\n' + JSON.stringify(missionsJson) + '\n```'));
  t = await TeumAI.breakdown(aiIn, KEY, fixedNow);
  ok(t.engine === 'gemini' && t.source === 'browser-key', '서버가 깨진 미션을 줘도 개인 키로 이어서 시도 (코드블록도 파싱)');
  fetchImpl = mkFetch({ ok: false, status: 404, json: async () => { throw new SyntaxError('Unexpected token <'); } }, () => Promise.reject(new TypeError('x')));
  t = await TeumAI.breakdown(aiIn, '', fixedNow);
  ok(t.engine === 'smart' && t.source === 'smart' && t.missions.length >= 3 && t.notice === '', '3순위: 서버 없음(404 HTML)+키 없음 → 스마트 엔진, 경고 없이 조용히 폴백');
  fetchImpl = mkFetch({ ok: false, status: 429, json: async () => ({ ok: false, error: 'RATE_LIMIT' }) }, () => Promise.reject(new TypeError('x')));
  t = await TeumAI.breakdown(aiIn, '', fixedNow);
  ok(t.engine === 'smart' && /한도/.test(t.notice) && /스마트/.test(t.notice), '서버 한도 초과(429) → 스마트 엔진 + 한도 안내');
  fetchImpl = mkFetch({ ok: false, status: 502, json: async () => ({ ok: false, error: 'NETWORK_ERROR' }) }, () => Promise.reject(new TypeError('x')));
  t = await TeumAI.breakdown(aiIn, '', fixedNow);
  ok(t.engine === 'smart' && /서버/.test(t.notice), '서버 502/504 → 스마트 엔진 + AI 서버 일시 장애 안내');
  fetchImpl = () => { throw new Error('sync boom'); };
  t = await TeumAI.breakdown(aiIn, KEY, fixedNow);
  ok(t.engine === 'smart' && t.missions.length >= 3, 'fetch가 동기적으로 터져도 breakdown은 throw 없이 폴백');

  const smartText = { headline: '', advice: '화요일은 70분 공강이 1번 있어요.' };
  const proxyBrief = { ok: true, status: 200, json: async () => ({ ok: true, mode: 'briefing', headline: '점심 공강 활용', advice: '식사 후 35분은 과제에 쓰세요.' }) };
  fetchImpl = mkFetch(proxyBrief, direct('x'));
  let coachR = await TeumAI.briefing(briefBody, '', smartText, fixedNow);
  ok(coachR.engine === 'gemini' && coachR.source === 'server' && coachR.headline === '점심 공강 활용' && coachR.advice.includes('35분'), '브리핑 1순위: 서버 응답 사용');
  fetchImpl = mkFetch({ ok: false, status: 404, json: async () => { throw new SyntaxError('html'); } }, direct('```json\n{"headline":"개인 키","advice":"공강에 가볍게 복습해요."}\n```'));
  coachR = await TeumAI.briefing(briefBody, KEY, smartText, fixedNow);
  ok(coachR.engine === 'gemini' && coachR.source === 'browser-key' && coachR.advice === '공강에 가볍게 복습해요.', '브리핑 2순위: 개인 키 직접 호출(코드블록 파싱)');
  fetchImpl = mkFetch({ ok: false, status: 404, json: async () => ({}) }, { ok: false, status: 429, json: async () => ({}) });
  coachR = await TeumAI.briefing(briefBody, KEY, smartText, fixedNow);
  ok(coachR.engine === 'smart' && coachR.advice === smartText.advice && /한도/.test(coachR.notice) && /스마트 기본 분석/.test(coachR.notice), '브리핑 3순위: 모두 실패 → 스마트 문구 그대로 + 안내');
  fetchImpl = () => Promise.reject(new TypeError('offline'));
  coachR = await TeumAI.briefing(briefBody, '', smartText, fixedNow);
  ok(coachR.engine === 'smart' && coachR.advice === smartText.advice && coachR.notice === '', '브리핑: 오프라인+키 없음 → 조용히 스마트 분석');
  fetchImpl = () => { throw new Error('sync boom'); };
  coachR = await TeumAI.briefing(null, KEY, null, fixedNow);
  ok(coachR.engine === 'smart' && coachR.advice === '' && coachR.headline === '', '브리핑: 입력/폴백이 null이어도 throw 없음');

  fetchImpl = mkFetch(proxyBrief, direct(JSON.stringify({ headline: 'a', advice: 'b' })));
  let tc = await TeumAI.testConnection(KEY, fixedNow);
  ok(tc.server.ok && tc.key.state === 'ok', '연결 테스트: 서버·개인 키 모두 정상');
  fetchImpl = mkFetch({ ok: false, status: 404, json: async () => ({}) }, { ok: false, status: 403, json: async () => ({}) });
  tc = await TeumAI.testConnection(KEY, fixedNow);
  ok(!tc.server.ok && /\/api\/gemini/.test(tc.server.message) && tc.key.state === 'fail' && /키/.test(tc.key.message), '연결 테스트: 서버 없음/키 거부를 각각 안내');
  tc = await TeumAI.testConnection('', fixedNow);
  ok(tc.key.state === 'none', '연결 테스트: 저장된 키가 없으면 none');
  fetchImpl = () => Promise.reject(new TypeError('network down'));

  // --- 입력 정규화 / 저장 / 보안 파일 ---
  const nb = Shared.normalizeBriefingInput({ dayName: '<b>화요일입니다</b>', energyMode: 'hack', blocks: new Array(50).fill({ kind: 'gap', start: 'x', duration: 99999 }), tasks: [{ title: '' }, { title: 't'.repeat(500) }] });
  ok(nb.blocks.length === 12 && nb.blocks[0].start === '' && nb.blocks[0].duration === 1440 && nb.energyMode === 'focus' && nb.tasks.length === 1 && nb.tasks[0].title.length === 60 && nb.dayName.length <= 4, '서버 입력 정규화: 개수·길이·범위·열거값 제한');
  ok(TeumStorage.normalize({ tasks: [{ title: 'a', tip: '팁'.repeat(200) }] }).tasks[0].tip.length === 100, '할 일 tip 필드 저장 시 100자로 제한');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  ok(html.indexOf('aiShared.js') > 0 && html.indexOf('aiShared.js') < html.indexOf('aiService.js'), 'index.html: aiShared.js가 aiService.js보다 먼저 로드');
  ok(/id="api-key-input"/.test(html) && /type="password" id="api-key-input"/.test(html) && html.includes('키 저장') && html.includes('연결 테스트') && html.includes('키 삭제') && html.includes('배포 버전에서는 별도 키 입력 없이 AI가 바로 작동합니다. 로컬 테스트나 개인 한도 사용 시에만 브라우저에 키를 저장하세요.'), '설정 탭: 비밀번호 입력 + [키 저장]/[연결 테스트]/[키 삭제] + 안내 문구');
  const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim());
  ok(gi.includes('.env') && gi.includes('.env.local'), '.gitignore: .env, .env.local 차단');
  ok(!/AIza[0-9A-Za-z_-]{20,}/.test(['aiShared.js', 'aiService.js', 'api/gemini.js', 'app.js', 'index.html', '.env.example'].map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n')), '소스·예시 파일에 하드코딩된 API 키 없음');
  global.fetch = realFetch;
  delete process.env.GEMINI_API_KEY;

  /* ---------- 저장소 방어 ---------- */
  section('저장소 / XSS 방어 기반');
  const garbage = TeumStorage.normalize({ classes: [{ day: 9 }, { day: 1, start: '25:00', end: '10:00' }, { day: 2, name: '<script>', start: '09:00', end: '10:00' }], tasks: [{ title: '' }, { title: 'ok', minutes: 'abc', place: 'zzz' }], logs: [{ minutes: -5, date: 'x' }], commute: { toSchool: 9999, mode: 'rocket' } });
  ok(garbage.classes.length === 1 && garbage.tasks.length === 1 && garbage.logs.length === 0, '손상된 저장 데이터는 걸러내고 정상 항목만 유지');
  ok(garbage.commute.toSchool === 180 && garbage.commute.mode === 'transit' && garbage.tasks[0].minutes === 20 && garbage.tasks[0].place === 'any', '범위 밖 값은 안전한 기본값으로 보정');
  store['teumcam_v2:state'] = '{broken json';
  const recovered = await TeumStorage.load();
  ok(recovered.classes.length === 18 && recovered.sampleLoaded, '저장 JSON이 깨져도 앱이 샘플 상태로 복구');
  await TeumStorage.setApiKey('  AIzaSECRET1234567890ABCD ');
  ok((await TeumStorage.getApiKey()) === 'AIzaSECRET1234567890ABCD', 'API 키 저장(공백 제거)');
  await TeumStorage.clearApiKey();
  ok((await TeumStorage.getApiKey()) === '', 'API 키 삭제');

  /* ---------- ⑥ Supabase 로그인 · 클라우드 동기화 · RLS ---------- */
  section('⑥ Supabase 연동 (설정 방어 / 로컬 모드 / 로그인 동기화 / RLS)');

  // --- supabaseConfig.js: 비어 있거나 잘못된 설정에서도 절대 throw 하지 않고 client=null ---
  const cfgSrc = fs.readFileSync(path.join(root, 'supabaseConfig.js'), 'utf8');
  const runCfg = (url, key, win) => {
    let src = cfgSrc.replace(/const SUPABASE_URL = '[^']*';/, `const SUPABASE_URL = ${JSON.stringify(url)};`)
      .replace(/const SUPABASE_PUBLISHABLE_KEY = '[^']*';/, `const SUPABASE_PUBLISHABLE_KEY = ${JSON.stringify(key)};`);
    const c = vm.createContext({ window: win || {}, console: { info() {}, warn() {} }, URL, atob });
    vm.runInContext(src, c);
    return vm.runInContext('TeumSupabase', c);
  };
  ok(/^const SUPABASE_URL = '[^'\r\n]*';\s*$/m.test(cfgSrc) && /^const SUPABASE_PUBLISHABLE_KEY = '[^'\r\n]*';\s*$/m.test(cfgSrc) && /Project URL/.test(cfgSrc) && /Publishable key/.test(cfgSrc), 'supabaseConfig.js: 붙여넣기용 빈 상수 + 안내 주석');
  let createArgs = null;
  const sdk = { supabase: { createClient: (u, k, o) => { createArgs = [u, k, o]; return { fake: true }; } } };
  const cOk = runCfg('https://abcd.supabase.co', 'sb_publishable_ABCDEFGHIJKLMNOP1234', sdk);
  ok(cOk.status === 'ok' && cOk.client && cOk.client.fake && createArgs[0] === 'https://abcd.supabase.co' && createArgs[2].auth.persistSession === true && createArgs[2].auth.detectSessionInUrl === false, '올바른 설정 → 클라이언트 생성(세션 유지, URL 세션 감지 끔)');
  ok(runCfg('', '', sdk).status === 'missing' && runCfg('', '', sdk).client === null, '값이 비어 있음 → missing, client=null (로컬 모드)');
  ok(runCfg('not a url', 'sb_publishable_ABCDEFGHIJKLMNOP1234', sdk).status === 'invalid', '잘못된 URL → invalid');
  ok(runCfg('https://abcd.supabase.co', 'short', sdk).status === 'invalid', '너무 짧은 키 → invalid');
  ok(runCfg('https://abcd.supabase.co', 'sb_secret_ABCDEFGHIJKLMNOP1234', sdk).client === null, 'Secret key는 브라우저에서 사용 거부');
  const jwtOf = (role) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.signaturesignaturesignature`;
  ok(runCfg('https://abcd.supabase.co', jwtOf('service_role'), sdk).status === 'invalid' && runCfg('https://abcd.supabase.co', jwtOf('anon'), sdk).status === 'ok', 'service_role JWT는 거부, anon JWT(구버전 키)는 허용');
  ok(runCfg('https://abcd.supabase.co', 'sb_publishable_ABCDEFGHIJKLMNOP1234', {}).status === 'no-sdk', 'CDN 미로딩 → no-sdk, client=null');
  ok(runCfg('https://abcd.supabase.co', 'sb_publishable_ABCDEFGHIJKLMNOP1234', { supabase: { createClient: () => { throw new Error('boom'); } } }).status === 'error', 'createClient가 예외를 던져도 앱은 멈추지 않음(error)');

  // --- 미설정 상태의 기존 vm: 로컬 모드 100% ---
  const Cloud = TeumStorage.cloud;
  ok(!Cloud.available() && Cloud.currentUser() === null && Cloud.getStatus() === 'off', '미설정: cloud.available()=false, 비로그인');
  const noCfgIn = await Cloud.signIn('a@b.co', 'secret1');
  const noCfgUp = await Cloud.signUp('a@b.co', 'secret1');
  ok(noCfgIn.ok === false && noCfgUp.ok === false && /설정/.test(noCfgIn.error) && (await Cloud.init()) === null && (await Cloud.signOut()).ok, '미설정: 로그인/가입은 안내 오류만 반환, init/signOut도 throw 없음');
  const localSt = TeumData.createSampleState(new Date());
  localSt.tasks.push({ id: 'tLocal1', title: '로컬 모드 저장 확인', minutes: 15, place: 'any', energy: 'light', kind: 'read', due: '', done: false, doneAt: null, source: 'manual', group: '', createdAt: Date.now() });
  await TeumStorage.save(localSt);
  ok((await TeumStorage.load()).tasks.some((x) => x.title === '로컬 모드 저장 확인'), '미설정: save/load는 localStorage로 그대로 동작');

  // --- 가짜 Supabase (RLS 흉내: 본인 행만 읽기/쓰기) ---
  const mkSb = () => {
    const sb = { rows: {}, session: null, listeners: [], calls: [], failNext: null, gate: null, clock: 1700000000000, accounts: {} };
    const fire = (ev, session) => setTimeout(() => sb.listeners.forEach((cb) => cb(ev, session)), 0);
    sb.auth = {
      getSession: async () => ({ data: { session: sb.session }, error: null }),
      onAuthStateChange: (cb) => { sb.listeners.push(cb); return { data: { subscription: { unsubscribe() {} } } }; },
      signInWithPassword: async ({ email, password }) => {
        const a = sb.accounts[email];
        if (!a || a.password !== password) return { data: { user: null, session: null }, error: { message: 'Invalid login credentials', status: 400, code: 'invalid_credentials' } };
        sb.session = { user: { id: a.id, email } };
        fire('SIGNED_IN', sb.session);
        return { data: { user: sb.session.user, session: sb.session }, error: null };
      },
      signUp: async ({ email, password }) => {
        if (sb.accounts[email]) return { data: { user: { id: 'x', identities: [] }, session: null }, error: null };
        if (password.length < 6) return { data: {}, error: { message: 'Password should be at least 6 characters', code: 'weak_password' } };
        const id = `uid-${email}`;
        sb.accounts[email] = { id, password };
        if (sb.autoConfirm) { sb.session = { user: { id, email } }; return { data: { user: sb.session.user, session: sb.session }, error: null }; }
        return { data: { user: { id, email, identities: [{}] }, session: null }, error: null };
      },
      signOut: async () => { sb.session = null; fire('SIGNED_OUT', null); return { error: null }; },
    };
    sb.from = (table) => {
      const q = { op: null, filters: {}, row: null, opts: null };
      q.select = () => { if (!q.op) q.op = 'select'; return q; };
      q.eq = (c, v) => { q.filters[c] = v; return q; };
      q.upsert = (row, opts) => { q.op = 'upsert'; q.row = row; q.opts = opts; return q; };
      q.maybeSingle = async () => {
        sb.calls.push({ table, op: q.op, filters: { ...q.filters }, row: q.row ? JSON.parse(JSON.stringify(q.row)) : null, opts: q.opts });
        if (sb.gate) await sb.gate;
        if (sb.failNext) { const e = sb.failNext; sb.failNext = null; return { data: null, error: e }; }
        const uid = sb.session && sb.session.user.id;
        if (q.op === 'select') {
          const row = sb.rows[q.filters.user_id];
          return { data: row && uid === q.filters.user_id ? { state: row.state, updated_at: row.updated_at } : null, error: null }; // RLS: 남의 행은 안 보임
        }
        if (!uid || q.row.user_id !== uid) return { data: null, error: { message: 'new row violates row-level security policy for table "teumcam_states"', code: '42501' } };
        sb.clock += 1000;
        sb.rows[uid] = { state: q.row.state, updated_at: new Date(sb.clock).toISOString() };
        return { data: { updated_at: sb.rows[uid].updated_at }, error: null };
      };
      return q;
    };
    return sb;
  };
  const resetLocal = () => { Object.keys(store).forEach((k) => { if (k.startsWith('teumcam_v2:') && k !== 'teumcam_v2:geminiKey') delete store[k]; }); };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const mkTask = (title) => ({ id: `t-${title}`, title, minutes: 20, place: 'any', energy: 'focus', kind: 'read', due: '', done: false, doneAt: null, source: 'manual', group: '', createdAt: Date.now() });

  // 1) 최초 로그인(서버에 데이터 없음) → 로컬 데이터 자동 업로드
  resetLocal();
  await TeumStorage.setApiKey('AIzaLOCALONLYKEY1234567890');
  const sb1 = mkSb();
  sb1.accounts['kim@univ.ac.kr'] = { id: 'u-kim', password: 'pw123456' };
  Cloud.useClient(sb1);
  const events = [];
  Cloud.onAuth((e) => events.push(e.type));
  const statuses = [];
  Cloud.onStatus((s) => statuses.push(s.status));
  ok(Cloud.available() && (await Cloud.init()) === null, '주입된 클라이언트: available, 저장된 세션 없음 → 비로그인');
  const bad = await Cloud.signIn('kim@univ.ac.kr', 'wrong-pass');
  ok(bad.ok === false && bad.error === '이메일 또는 비밀번호가 올바르지 않아요.', '잘못된 비밀번호 → 한국어 오류 메시지');
  const myLocal = await TeumStorage.load();
  myLocal.tasks.push(mkTask('로그인 전에 만든 할 일'));
  myLocal.gapPrefs['d2:770-840'] = { buffer: true, rest: '' };
  myLocal.logs.push({ id: 'l-mine', date: TeumData.dateKey(new Date()), minutes: 25, title: '내 기록', blockType: 'gap', ts: Date.now(), sample: false });
  await TeumStorage.save(myLocal);
  ok(sb1.calls.length === 0, '비로그인 상태의 save는 서버 호출 없음(로컬만)');
  const li = await Cloud.signIn('kim@univ.ac.kr', 'pw123456');
  ok(li.ok && Cloud.currentUser().email === 'kim@univ.ac.kr' && Cloud.currentUser().id === 'u-kim', '로그인 성공 → 사용자 정보');
  const s1 = await Cloud.syncOnLogin();
  ok(s1.ok && s1.source === 'local-uploaded' && Cloud.getStatus() === 'synced' && Cloud.isReady(), '서버 데이터 없음 → 로컬 데이터 자동 업로드 → synced');
  const up1 = sb1.rows['u-kim'];
  ok(up1 && up1.state.tasks.some((x) => x.title === '로그인 전에 만든 할 일') && up1.state.classes.length === 18 && up1.state.logs.some((l) => l.id === 'l-mine') && up1.state.gapPrefs['d2:770-840'].buffer === true && up1.state.commute && up1.state.settings,
    '업로드 내용: 시간표·통학·할 일·식사/휴식 상태·되찾은 시간 기록 포함');
  ok(!JSON.stringify(up1).includes('AIzaLOCALONLYKEY') && !JSON.stringify(sb1.calls).includes('AIzaLOCALONLYKEY'), 'Gemini API 키는 클라우드로 전송되지 않음');
  ok(sb1.calls.every((c) => c.table === 'teumcam_states') && sb1.calls.filter((c) => c.op === 'select').every((c) => c.filters.user_id === 'u-kim') && sb1.calls.find((c) => c.op === 'upsert').opts.onConflict === 'user_id' && sb1.calls.find((c) => c.op === 'upsert').row.user_id === 'u-kim', '쿼리: teumcam_states, 본인 user_id 필터, upsert(onConflict=user_id)');
  await wait(20);
  ok(events.length === 0, '명시적 로그인 직후 인증 이벤트는 중복 동기화를 일으키지 않음');

  // 2) 변경 시 자동 저장(upsert, 디바운스로 묶임)
  const before = sb1.calls.length;
  const cur = await TeumStorage.load();
  cur.tasks.push(mkTask('클라우드 자동저장 1'));
  await TeumStorage.save(cur);
  cur.tasks.push(mkTask('클라우드 자동저장 2'));
  await TeumStorage.save(cur);
  ok(Cloud.getStatus() === 'syncing' && sb1.calls.length === before, '저장 직후: 동기화 중 표시, 디바운스 대기');
  await wait(1000);
  ok(sb1.calls.length === before + 1 && sb1.rows['u-kim'].state.tasks.some((x) => x.title === '클라우드 자동저장 2') && Cloud.getStatus() === 'synced', '연속 저장은 1번의 upsert로 합쳐져 최신 상태가 서버에 반영 → synced');

  // 3) 업로드 실패 → error 상태, 로컬은 안전, 재시도 성공
  const cur2 = await TeumStorage.load();
  cur2.tasks.push(mkTask('오프라인에서 만든 할 일'));
  sb1.failNext = { message: 'Failed to fetch' };
  await TeumStorage.save(cur2);
  const fl = await Cloud.flush();
  ok(!fl.ok && Cloud.getStatus() === 'error' && /네트워크/.test(Cloud.getError()) && (await TeumStorage.load()).tasks.some((x) => x.title === '오프라인에서 만든 할 일'), '네트워크 실패: error 상태 + 한국어 안내, 로컬 데이터는 유지');
  const fl2 = await Cloud.flush();
  ok(fl2.ok && Cloud.getStatus() === 'synced' && sb1.rows['u-kim'].state.tasks.some((x) => x.title === '오프라인에서 만든 할 일'), '재시도 성공 → 대기 중이던 변경이 서버에 반영');

  // 4) RLS: 남의 행에는 쓸 수 없고(거부), 읽어도 보이지 않음 (정책 동작 흉내 + 클라이언트 필터)
  const rlsWrite = await sb1.from('teumcam_states').upsert({ user_id: 'u-someone-else', state: {} }, { onConflict: 'user_id' }).select('updated_at').maybeSingle();
  const rlsRead = await sb1.from('teumcam_states').select('state').eq('user_id', 'u-someone-else').maybeSingle();
  ok(rlsWrite.error && rlsWrite.error.code === '42501' && rlsRead.data === null, 'RLS 시뮬레이션: 타인 user_id로의 쓰기 거부 · 조회 불가');
  sb1.failNext = { message: 'permission denied for table teumcam_states', code: '42501' };
  const cur2b = await TeumStorage.load();
  cur2b.tasks.push(mkTask('권한 오류 테스트'));
  await TeumStorage.save(cur2b);
  await Cloud.flush();
  ok(Cloud.getStatus() === 'error' && /권한/.test(Cloud.getError()), '권한(RLS) 오류는 앱을 멈추지 않고 안내 문구로 표시');
  await Cloud.flush();

  // 5) 로그아웃 → 로컬 모드 복귀 (대기 중 변경은 먼저 업로드, 로컬 데이터 유지, 이후 서버 호출 없음)
  const cur3 = await TeumStorage.load();
  cur3.tasks.push(mkTask('로그아웃 직전 변경'));
  await TeumStorage.save(cur3);
  await Cloud.signOut();
  ok(sb1.rows['u-kim'].state.tasks.some((x) => x.title === '로그아웃 직전 변경'), '로그아웃 전에 대기 중이던 변경을 먼저 업로드');
  ok(Cloud.currentUser() === null && Cloud.getStatus() === 'off' && !Cloud.isReady() && sb1.session === null, '로그아웃 → 비로그인/off');
  const callsAfterOut = sb1.calls.length;
  const cur4 = await TeumStorage.load();
  cur4.tasks.push(mkTask('로그아웃 후 로컬 변경'));
  await TeumStorage.save(cur4);
  await wait(900);
  ok(sb1.calls.length === callsAfterOut && (await TeumStorage.load()).tasks.some((x) => x.title === '로그아웃 후 로컬 변경'), '로그아웃 후에는 서버 호출 없이 로컬에만 저장');
  await wait(20);

  // 6) 재로그인: 서버 데이터가 있으면 불러와 덮어쓰기 (덮어쓰는 로컬 데이터는 백업)
  const li2 = await Cloud.signIn('kim@univ.ac.kr', 'pw123456');
  const s2 = await Cloud.syncOnLogin();
  const afterLogin = await TeumStorage.load();
  ok(li2.ok && s2.ok && s2.source === 'cloud' && s2.changed && s2.backedUp && afterLogin.tasks.some((x) => x.title === '로그아웃 직전 변경') && !afterLogin.tasks.some((x) => x.title === '로그아웃 후 로컬 변경'), '서버에 데이터가 있으면 불러와 화면 상태를 즉시 교체');
  const bk = Cloud.getBackup();
  ok(bk && bk.state.tasks.some((x) => x.title === '로그아웃 후 로컬 변경'), '교체 직전 로컬 데이터는 localBackup에 보관(데이터 유실 방지)');
  ok((await Cloud.syncOnLogin()).noop === true, '이미 동기화된 상태에서 재호출은 no-op');

  // 7) 다른 기기에서 바뀐 내용 감지(checkRemote)
  ok((await Cloud.checkRemote()).changed === false, 'checkRemote: 변경 없으면 changed=false');
  sb1.clock += 5000;
  const remoteEdit = JSON.parse(JSON.stringify(sb1.rows['u-kim'].state));
  remoteEdit.tasks.push(mkTask('다른 기기에서 추가'));
  sb1.rows['u-kim'] = { state: remoteEdit, updated_at: new Date(sb1.clock).toISOString() };
  const rc = await Cloud.checkRemote();
  ok(rc.changed && rc.state.tasks.some((x) => x.title === '다른 기기에서 추가') && (await TeumStorage.load()).tasks.some((x) => x.title === '다른 기기에서 추가'), 'checkRemote: 다른 기기 변경을 불러와 로컬에 반영');
  await Cloud.signOut();

  // 8) 다른 계정이 같은 브라우저로 최초 로그인 → 이전 계정의 로컬 데이터를 올리지 않는다
  sb1.accounts['lee@univ.ac.kr'] = { id: 'u-lee', password: 'pw654321' };
  await Cloud.signIn('lee@univ.ac.kr', 'pw654321');
  const s3 = await Cloud.syncOnLogin();
  const leeRow = sb1.rows['u-lee'];
  ok(s3.ok && s3.source === 'local-uploaded' && s3.changed && leeRow && !JSON.stringify(leeRow.state).includes('다른 기기에서 추가') && leeRow.state.sampleLoaded === true, '다른 계정 최초 로그인: 이전 계정의 로컬 데이터는 업로드하지 않고 샘플로 시작');
  await Cloud.signOut();

  // 9) 초기 동기화 중 사용자가 수정하면 로컬 우선(서버 원본은 백업)
  resetLocal();
  const sb2 = mkSb();
  sb2.accounts['park@univ.ac.kr'] = { id: 'u-park', password: 'pw123456' };
  sb2.rows['u-park'] = { state: { ...TeumData.createSampleState(new Date()), tasks: [mkTask('서버에 있던 할 일')] }, updated_at: new Date(1700000001000).toISOString() };
  Cloud.useClient(sb2);
  await Cloud.init();
  await Cloud.signIn('park@univ.ac.kr', 'pw123456');
  let release;
  sb2.gate = new Promise((r) => { release = r; });
  const syncP = Cloud.syncOnLogin();
  const racing = await TeumStorage.load();
  racing.tasks.push(mkTask('동기화 중 수정'));
  await TeumStorage.save(racing);
  release();
  sb2.gate = null;
  const s4 = await syncP;
  ok(s4.ok && s4.source === 'local-wins' && sb2.rows['u-park'].state.tasks.some((x) => x.title === '동기화 중 수정') && Cloud.getBackup().state.tasks.some((x) => x.title === '서버에 있던 할 일'), '로그인 동기화 중의 수정은 덮어쓰이지 않음(로컬 우선 + 서버 원본 백업)');

  // 10) 초기 동기화 실패 → 업로드하지 않고(서버 데이터 보호) error, 복구 후 재시도
  await Cloud.signOut();
  resetLocal();
  const sb3 = mkSb();
  sb3.accounts['choi@univ.ac.kr'] = { id: 'u-choi', password: 'pw123456' };
  sb3.rows['u-choi'] = { state: { ...TeumData.createSampleState(new Date()), tasks: [mkTask('서버 보호 대상')] }, updated_at: new Date(1700000002000).toISOString() };
  Cloud.useClient(sb3);
  await Cloud.init();
  await Cloud.signIn('choi@univ.ac.kr', 'pw123456');
  sb3.failNext = { message: 'Failed to fetch' };
  const s5 = await Cloud.syncOnLogin();
  const edit5 = await TeumStorage.load();
  edit5.tasks.push(mkTask('연결 실패 중 로컬 수정'));
  await TeumStorage.save(edit5);
  await wait(900);
  ok(!s5.ok && Cloud.getStatus() === 'error' && sb3.calls.every((c) => c.op === 'select') && sb3.rows['u-choi'].state.tasks.some((x) => x.title === '서버 보호 대상'), '초기 동기화 실패 시 서버 데이터를 덮어쓰지 않고 error 표시, 앱은 로컬로 계속 동작');
  const s6 = await Cloud.syncOnLogin();
  ok(s6.ok && Cloud.getStatus() === 'synced', '연결 복구 후 재시도하면 동기화 완료');
  await Cloud.signOut();

  // 11) 회원가입 흐름
  const sb4 = mkSb();
  Cloud.useClient(sb4);
  await Cloud.init();
  const su1 = await Cloud.signUp('new@univ.ac.kr', 'pw123456');
  ok(su1.ok && su1.needsConfirm && !su1.signedIn && Cloud.currentUser() === null, '회원가입(이메일 인증 켜짐): 확인 메일 안내, 아직 비로그인');
  const su2 = await Cloud.signUp('new@univ.ac.kr', 'pw123456');
  ok(!su2.ok && /이미 가입/.test(su2.error), '이미 가입된 이메일 → 안내');
  const su3 = await Cloud.signUp('weak@univ.ac.kr', '123');
  ok(!su3.ok && /6자/.test(su3.error), '약한 비밀번호 → 한국어 안내');
  sb4.autoConfirm = true;
  const su4 = await Cloud.signUp('fast@univ.ac.kr', 'pw123456');
  ok(su4.ok && su4.signedIn && Cloud.currentUser().email === 'fast@univ.ac.kr', '회원가입(인증 꺼짐): 즉시 로그인');
  await Cloud.signOut();
  sb4.listeners.length = 0;

  // 12) 저장된 세션 복원 + 다른 탭 로그아웃 이벤트
  resetLocal();
  const sb5 = mkSb();
  sb5.session = { user: { id: 'u-restore', email: 'restore@univ.ac.kr' } };
  Cloud.useClient(sb5);
  const restored = await Cloud.init();
  ok(restored && restored.email === 'restore@univ.ac.kr' && Cloud.currentUser().id === 'u-restore', '새로고침 후 저장된 세션 복원');
  const evs = [];
  Cloud.onAuth((e) => evs.push(e));
  sb5.listeners.forEach((cb) => cb('SIGNED_OUT', null));
  await wait(20);
  ok(Cloud.currentUser() === null && evs.some((e) => e.type === 'signed-out'), '다른 탭 로그아웃/세션 만료 이벤트 → 로컬 모드 복귀 알림');

  // 13) 클라이언트가 예외를 던져도 앱 저장은 계속 동작
  const sb6 = mkSb();
  sb6.session = { user: { id: 'u-boom', email: 'boom@univ.ac.kr' } };
  Cloud.useClient(sb6);
  await Cloud.init();
  sb6.from = () => { throw new Error('sdk exploded'); };
  const boomSync = await Cloud.syncOnLogin();
  const stBoom = await TeumStorage.load();
  stBoom.tasks.push(mkTask('SDK 오류 중 저장'));
  const savedOk = await TeumStorage.save(stBoom);
  ok(!boomSync.ok && savedOk === true && (await TeumStorage.load()).tasks.some((x) => x.title === 'SDK 오류 중 저장'), 'SDK가 예외를 던져도 sync는 {ok:false}, 로컬 저장은 정상');
  await Cloud.signOut();
  Cloud.useClient(null);
  ok(!Cloud.available(), '클라이언트 제거 시 다시 로컬 전용');
  ok((await TeumStorage.getApiKey()) === 'AIzaLOCALONLYKEY1234567890', 'Gemini 키는 로그인/로그아웃과 무관하게 로컬에 유지');

  // --- 정적 검사: HTML / SQL ---
  const htmlS = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const iCdn = htmlS.indexOf('@supabase/supabase-js@2');
  ok(iCdn > 0 && iCdn < htmlS.indexOf('supabaseConfig.js') && htmlS.indexOf('supabaseConfig.js') < htmlS.indexOf('storage.js'), 'index.html: Supabase JS v2 CDN → supabaseConfig.js → storage.js 순서');
  const hdr = htmlS.slice(htmlS.indexOf('<header'), htmlS.indexOf('</header>'));
  ok(hdr.indexOf('goto-ai') > 0 && hdr.indexOf('data-action="auth-open"') > hdr.indexOf('goto-ai') && />로그인</.test(hdr), '헤더: ✨ AI 과제 쪼개기 버튼 옆에 [로그인] 버튼');
  ok(/id="auth-modal"/.test(htmlS) && /type="email" id="auth-email"/.test(htmlS) && /type="password" id="auth-password"/.test(htmlS) && /data-action="auth-logout"/.test(htmlS), '로그인 모달: 이메일/비밀번호(마스킹) 폼 + 로그아웃');
  const sqlTxt = fs.readFileSync(path.join(root, 'supabase', 'teumcam_states.sql'), 'utf8');
  const policies = (sqlTxt.match(/create policy/g) || []).length;
  ok(/enable row level security/i.test(sqlTxt) && policies === 4 && ['select', 'insert', 'update', 'delete'].every((op) => new RegExp(`for ${op}`, 'i').test(sqlTxt)) && (sqlTxt.match(/auth\.uid\(\)\) = user_id/g) || []).length >= 5, 'SQL: RLS 활성화 + select/insert/update/delete 4개 정책(auth.uid() = user_id)');
  ok(/revoke all on public\.teumcam_states from anon/i.test(sqlTxt) && /user_id\s+uuid primary key references auth\.users/i.test(sqlTxt), 'SQL: anon 권한 제거, user_id는 auth.users 참조 PK(사용자당 1행)');
  const cfgLines = cfgSrc.split(/\r?\n/).filter((l) => /^const SUPABASE_/.test(l));
  ok(cfgLines.length === 2 && cfgLines.every((l) => /= '[^'\r\n]*';\s*$/.test(l)) && !/sb_secret_[A-Za-z0-9]|service_role['"]?\s*[:=]\s*['"]?ey/.test(cfgSrc), 'supabaseConfig.js: 값은 한 줄 문자열이고 Secret/service_role 키가 들어있지 않음');
  const liveCfg = vm.runInContext('TeumSupabase', (() => { const c = vm.createContext({ console: { info() {}, warn() {} }, URL, atob: (s) => Buffer.from(s, 'base64').toString('binary'), window: { supabase: { createClient: () => ({ fake: true }) } } }); vm.runInContext(cfgSrc, c); return c; })());
  ok(['ok', 'missing'].includes(liveCfg.status), `실제 supabaseConfig.js 값이 유효함(상태: ${liveCfg.status})`);
  ok(!/\/(rest|auth)\/v1/.test(cfgSrc.split(/\r?\n/).filter((l) => /^const SUPABASE_URL/.test(l))[0]), 'SUPABASE_URL은 /rest/v1 없는 프로젝트 기본 주소');

  console.log(`\n결과: ${pass} 통과 / ${fail} 실패`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });


