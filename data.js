'use strict';

/**
 * data.js
 * - 공용 상수 / 날짜 유틸
 * - 샘플 대학생 데이터 (시간표, 통학, 할 일, 완료 기록)
 * - 상황별 추천 템플릿
 * - 자체 스마트 과제 쪼개기 엔진 (API 키가 없어도 동작하는 폴백)
 */
const TeumData = (() => {
  const DAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];
  const PLACE_LABEL = { transit: '대중교통', desk: '캠퍼스 책상', any: '어디서나' };
  const ENERGY_LABEL = { focus: '집중', light: '가벼움' };
  const COMMUTE_LABEL = { transit: '대중교통', car: '자차 운전', walk: '도보' };
  const KIND_LABEL = { read: '읽기', audio: '듣기', write: '쓰기', practice: '문제풀이', rest: '휴식' };
  /** 눈·손을 쓰지 않아도 되는 미션 종류 (자차/도보 통학 시 허용) */
  const HANDS_FREE_KINDS = ['audio', 'rest'];
  const MINUTE_OPTIONS = [10, 15, 20, 30, 45, 60];

  /* ---------- 날짜 / ID 유틸 ---------- */
  const pad = (n) => String(n).padStart(2, '0');
  const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parseDateKey = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const addDays = (d, n) => {
    const r = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    r.setDate(r.getDate() + n);
    return r;
  };
  /** 해당 주 월요일 (자정) */
  const mondayOf = (d) => addDays(d, -((d.getDay() + 6) % 7));
  /** 월~일 7개 날짜 키 */
  const weekKeys = (d) => {
    const mon = mondayOf(d);
    return Array.from({ length: 7 }, (_, i) => dateKey(addDays(mon, i)));
  };
  /** 오늘 기준 남은 일수 (마감일 문자열 → 정수, 잘못된 값은 null) */
  const daysUntil = (due, now = new Date()) => {
    const dd = parseDateKey(due);
    if (!dd) return null;
    const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((dd - t0) / 86400000);
  };
  let uidSeq = 0;
  const uid = (prefix = 'id') =>
    `${prefix}_${Date.now().toString(36)}${(uidSeq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  /* ---------- 상태 기본값 ---------- */
  /** 샘플 구성이 바뀌면 올린다 → 수정하지 않은 옛 샘플은 접속 시 최신 샘플로 자동 교체 */
  const SAMPLE_VERSION = 3;
  const DEFAULT_BUFFER = 35; // 식사·이동 버퍼 기본값(분)
  const emptyState = () => ({
    version: 1,
    sampleVersion: 0,
    // remoteOnCampus: true면 원격강의도 캠퍼스에서 듣는다고 보고 통학을 계산 (기본: 집에서 수강)
    commute: { toSchool: 30, fromSchool: 30, mode: 'transit', remoteOnCampus: false },
    classes: [],
    tasks: [],
    logs: [],
    // bufferMin: 공강 카드의 '식사·이동' 버퍼(분) / demoHidden: 샘플 안내 배너 닫음 여부
    settings: { mode: 'focus', bufferMin: DEFAULT_BUFFER, demoHidden: false },
    // 공강 블록별 토글: { 'd2:770-840': { buffer: true, rest: '2026-11-24' } }  (buffer=매주 반복, rest=해당 날짜 하루만)
    gapPrefs: {},
    sampleLoaded: false,
  });

  /* ---------- 작업 종류 추정 ---------- */
  function inferKind(title) {
    const t = String(title || '');
    if (/휴식|명상|스트레칭|쉬기|쉬어|멍/.test(t)) return 'rest';
    if (/듣기|듣고|들으|음성|녹음|팟캐스트|인강|강의 복습|오디오/.test(t)) return 'audio';
    if (/풀이|풀기|문제|기출|암기|단어|퀴즈|오답/.test(t)) return 'practice';
    if (/쓰기|작성|집필|정리|요약|초안|개요|메모|노트/.test(t)) return 'write';
    return 'read';
  }

  /* ---------- 샘플 데이터 ---------- */
  /** 일정 종류: lecture(수업; 대면/원격) · work(교내 근로) · activity(소그룹·동아리) */
  const CLASS_TYPES = ['lecture', 'work', 'activity'];
  /**
   * 일정의 type/delivery를 정규화한다. 구버전 데이터(type 없음, 이름 끝에 '(원격강의)' 표기)도 안전하게 변환.
   * @returns {{name:string, type:'lecture'|'work'|'activity', delivery:'onsite'|'remote'|''}}
   */
  function classMeta(c) {
    let name = String((c && c.name) || '').trim();
    let delivery = c && c.delivery;
    const m = /\s*\((원격강의|대면강의)\)\s*$/.exec(name);
    if (m) {
      name = name.slice(0, m.index).trim();
      if (!delivery) delivery = m[1] === '원격강의' ? 'remote' : 'onsite';
    }
    let type = c && CLASS_TYPES.includes(c.type) ? c.type : null;
    if (!type) type = /근로|아르바이트|알바/.test(name) ? 'work' : /동아리|소그룹|모임|스터디/.test(name) ? 'activity' : 'lecture';
    delivery = type === 'lecture' ? (delivery === 'remote' ? 'remote' : 'onsite') : '';
    return { name: name || '수업', type, delivery };
  }

  // [요일, 이름, 시작, 종료, type, delivery] — 개인 강의실 정보 없이 유형으로만 구분
  const SAMPLE_CLASSES = [
    // 월
    [1, '그림책과인성함양', '09:10', '10:50', 'lecture', 'remote'],
    [1, '글로벌경영', '11:00', '11:50', 'lecture', 'remote'],
    [1, '글로벌경영', '12:00', '12:50', 'lecture', 'onsite'],
    [1, '인적자원관리', '13:10', '15:00', 'lecture', 'onsite'],
    // 화
    [2, '인생책독서클럽', '09:10', '10:50', 'lecture', 'onsite'],
    [2, '경영분석', '11:00', '12:50', 'lecture', 'onsite'],
    [2, '소그룹·동아리 모임', '14:00', '15:00', 'activity', ''],
    [2, '인적자원관리', '16:10', '17:00', 'lecture', 'onsite'],
    [2, '교내 근로', '17:00', '18:00', 'work', ''],
    // 수
    [3, '글로벌경영', '09:10', '10:00', 'lecture', 'remote'],
    [3, '그림책과인성함양', '11:00', '11:50', 'lecture', 'onsite'],
    [3, '마케팅', '13:10', '15:00', 'lecture', 'onsite'],
    [3, '교내 근로', '15:00', '17:00', 'work', ''],
    // 목
    [4, '교내 근로', '09:00', '10:00', 'work', ''],
    [4, '경영분석', '10:10', '10:50', 'lecture', 'onsite'],
    [4, '인생책독서클럽', '11:00', '11:50', 'lecture', 'onsite'],
    [4, '마케팅', '14:10', '15:00', 'lecture', 'onsite'],
    // 금
    [5, '교내 근로', '14:00', '17:00', 'work', ''],
  ];

  // [제목, 분, 장소, 에너지, 마감까지 일수(없으면 null), 완료여부]
  const SAMPLE_TASKS = [
    ['경영분석 강의 필기 핵심 공식 3개 복습', 20, 'desk', 'focus', 2, false],
    ['마케팅 사례 조사 아티클 1편 읽기', 15, 'transit', 'light', null, false],
    ['자격증 기출문제 10문제 풀고 오답 체크', 30, 'desk', 'focus', 3, false],
    ['인적자원관리 팀플 자료 초안 목차 잡기', 45, 'desk', 'focus', 5, false],
    ['통학길 영단어·전공 핵심 용어 15개 암기', 15, 'transit', 'light', null, false],
    ['인생책독서클럽 발제문 한 문단 정리', 20, 'desk', 'focus', 4, false],
    ['오늘 할 일 우선순위 점검 및 10분 눈 휴식', 10, 'any', 'light', null, false],
    ['글로벌경영 원격강의 퀴즈 복습', 25, 'desk', 'light', 1, false],
    ['전공 핵심 개념 플래시카드 15장 복습', 20, 'transit', 'focus', null, false],
  ];

  // 요일 인덱스 0=월 … 6=일, [분, 구분]
  const SAMPLE_LOG_THIS = [
    [[15, 'commute'], [30, 'gap']],
    [[20, 'commute'], [25, 'gap'], [15, 'commute']],
    [[30, 'gap'], [15, 'commute']],
    [[35, 'commute'], [45, 'gap'], [20, 'gap']],
    [[25, 'commute'], [30, 'gap']],
    [[20, 'gap']],
    [[15, 'commute']],
  ];
  const SAMPLE_LOG_LAST = [
    [[15, 'commute']],
    [[20, 'gap'], [15, 'commute']],
    [[30, 'gap']],
    [[20, 'commute'], [25, 'gap']],
    [[15, 'commute'], [20, 'gap']],
    [],
    [[15, 'commute']],
  ];
  const SAMPLE_LOG_TITLES = {
    commute: ['통학길 영단어·전공 용어 암기', '마케팅 사례 아티클 읽기', '인적자원관리 강의 음성 복습', '글로벌경영 핵심 용어 훑어보기'],
    gap: ['경영분석 필기 공식 복습', '자격증 기출문제 풀이', '인적자원관리 팀플 목차 잡기', '인생책독서클럽 발제문 정리'],
  };

  function createSampleState(now = new Date()) {
    const st = emptyState();
    st.commute = { toSchool: 35, fromSchool: 35, mode: 'transit', remoteOnCampus: false };
    st.sampleLoaded = true;
    st.sampleVersion = SAMPLE_VERSION;
    st.classes = SAMPLE_CLASSES.map(([day, name, start, end, type, delivery]) => ({ id: uid('c'), day, name, start, end, type, delivery }));

    const base = Date.now();
    st.tasks = SAMPLE_TASKS.map(([title, minutes, place, energy, dueIn, done], i) => ({
      id: uid('t'),
      title,
      minutes,
      place,
      energy,
      kind: inferKind(title),
      due: dueIn === null ? '' : dateKey(addDays(now, dueIn)),
      done,
      doneAt: done ? base - 3600000 : null,
      source: 'sample',
      createdAt: base + (SAMPLE_TASKS.length - i),
    }));

    const todayStr = dateKey(now);
    const thisMon = mondayOf(now);
    [[-7, SAMPLE_LOG_LAST], [0, SAMPLE_LOG_THIS]].forEach(([shift, table]) => {
      table.forEach((entries, i) => {
        const day = addDays(thisMon, shift + i);
        if (dateKey(day) > todayStr) return; // 미래 기록은 만들지 않는다
        entries.forEach(([minutes, blockType], j) => {
          const titles = SAMPLE_LOG_TITLES[blockType];
          const ts = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9 + j * 3, 10).getTime();
          st.logs.push({
            id: uid('l'),
            date: dateKey(day),
            minutes,
            title: titles[(i + j) % titles.length],
            blockType,
            ts,
            sample: true, // '내 시간표로 새로 시작' 시 가짜 기록만 골라 지우기 위한 표시
          });
        });
      });
    });
    return st;
  }

  /* ---------- 상황별 추천 템플릿 ---------- */
  // place: transit(이동 중에도 가능) / desk(책상 필요) / any
  // kind: read | audio | write | practice | rest
  const TEMPLATES = [
    { id: 'tp01', title: '오늘 수업 필기 눈으로 훑어보기', minutes: 15, place: 'transit', energy: 'light', kind: 'read' },
    { id: 'tp02', title: '강의 녹음·요약본 음성으로 복습', minutes: 15, place: 'transit', energy: 'light', kind: 'audio' },
    { id: 'tp03', title: '전공 교재 한 챕터 핵심만 읽기', minutes: 20, place: 'transit', energy: 'focus', kind: 'read' },
    { id: 'tp04', title: '인강·팟캐스트로 자격증 이론 듣기', minutes: 30, place: 'transit', energy: 'focus', kind: 'audio' },
    { id: 'tp05', title: '영단어 앱으로 20개 암기', minutes: 10, place: 'transit', energy: 'light', kind: 'practice' },
    { id: 'tp06', title: '눈 감고 호흡 명상하며 쉬기', minutes: 30, place: 'transit', energy: 'light', kind: 'rest' },
    { id: 'tp07', title: '좋아하는 음악 들으며 머리 비우기', minutes: 15, place: 'transit', energy: 'light', kind: 'rest' },
    { id: 'tp08', title: '핵심 개념 O/X 퀴즈로 점검', minutes: 20, place: 'transit', energy: 'focus', kind: 'practice' },
    { id: 'tp09', title: '과제 개요(목차) 초안 작성', minutes: 20, place: 'desk', energy: 'focus', kind: 'write' },
    { id: 'tp10', title: '기출문제 10문항 풀이', minutes: 30, place: 'desk', energy: 'focus', kind: 'practice' },
    { id: 'tp11', title: '레포트 본문 한 단락 집필', minutes: 45, place: 'desk', energy: 'focus', kind: 'write' },
    { id: 'tp12', title: '논문·자료 2편 읽고 핵심 메모', minutes: 60, place: 'desk', energy: 'focus', kind: 'read' },
    { id: 'tp13', title: '오늘 배운 내용 3줄 요약 노트', minutes: 15, place: 'desk', energy: 'light', kind: 'write' },
    { id: 'tp14', title: '필기 노션·노트에 깔끔하게 옮기기', minutes: 20, place: 'desk', energy: 'light', kind: 'write' },
    { id: 'tp15', title: '스트레칭하고 물 한 잔 마시기', minutes: 10, place: 'any', energy: 'light', kind: 'rest' },
    { id: 'tp16', title: '틀린 문제 오답노트 정리', minutes: 30, place: 'desk', energy: 'light', kind: 'practice' },
    { id: 'tp17', title: '내일 일정 확인하고 우선순위 3개 정하기', minutes: 10, place: 'any', energy: 'light', kind: 'write' },
    { id: 'tp18', title: '짧은 교양 팟캐스트 듣기', minutes: 15, place: 'any', energy: 'light', kind: 'audio' },
    { id: 'tp19', title: '영어 듣기·쉐도잉 연습', minutes: 15, place: 'any', energy: 'focus', kind: 'audio' },
    { id: 'tp20', title: '눈 감고 잠깐 쉬기', minutes: 10, place: 'any', energy: 'light', kind: 'rest' },
  ];

  /* ---------- 자체 스마트 과제 쪼개기 엔진 ---------- */
  // 단계 정의: t(제목, {s}=주제), m(분), p(장소), e(에너지), d(난이도), k(종류)
  // alt: 대중교통 선호일 때 책상 단계를 대체하는 이동 중 버전
  const CATEGORIES = [
    {
      name: 'coding',
      re: /코딩|프로그래밍|개발|알고리즘|코테|코드|자바|파이썬|python|java|sql|프론트|백엔드/i,
      steps: [
        { t: '{s} · 오늘 구현할 기능·문제를 한 문장으로 정의하기', m: 10, p: 'any', e: 'light', d: '쉬움', k: 'write' },
        { t: '{s} · 관련 개념·문서를 읽고 접근법 메모하기', m: 20, p: 'transit', e: 'focus', d: '보통', k: 'read' },
        { t: '{s} · 핵심 코드(문제) 하나 직접 구현해 보기', m: 30, p: 'desk', e: 'focus', d: '어려움', k: 'practice', alt: '{s} · 어제 짠 코드를 리뷰하며 개선점 3개 적기' },
        { t: '{s} · 막힌 부분 정리하고 다음에 할 일 남기기', m: 15, p: 'desk', e: 'light', d: '쉬움', k: 'write', alt: '{s} · 다음에 할 일 목록만 간단히 메모하기' },
      ],
    },
    {
      name: 'career',
      re: /자소서|자기소개서|이력서|포트폴리오|면접|취업|인턴|지원서|공모전/,
      steps: [
        { t: '{s} · 지원 직무가 요구하는 역량 3가지 정리하기', m: 15, p: 'transit', e: 'light', d: '쉬움', k: 'read' },
        { t: '{s} · 연결되는 내 경험 사례 3개 떠올려 적기', m: 20, p: 'any', e: 'focus', d: '보통', k: 'write' },
        { t: '{s} · 사례 하나를 STAR 구조로 초안 쓰기', m: 30, p: 'desk', e: 'focus', d: '어려움', k: 'write', alt: '{s} · 사례를 STAR 순서로 소리 내어 말하며 정리하기', altKind: 'audio' },
        { t: '{s} · 쓴 내용을 소리 내어 읽고 어색한 문장 고치기', m: 20, p: 'desk', e: 'light', d: '보통', k: 'write', alt: '{s} · 쓴 내용을 눈으로 훑으며 고칠 문장 표시하기' },
      ],
    },
    {
      name: 'language',
      re: /영어|토익|토플|회화|단어|영단어|일본어|중국어|jlpt|hsk|오픽|스피킹/i,
      steps: [
        { t: '{s} · 오늘 외울 단어·표현 20개 훑어보기', m: 15, p: 'transit', e: 'light', d: '쉬움', k: 'practice' },
        { t: '{s} · 원어민 음성 20분 집중해서 듣기', m: 20, p: 'transit', e: 'light', d: '보통', k: 'audio' },
        { t: '{s} · 문법·문장 구조 10문항 풀이', m: 25, p: 'desk', e: 'focus', d: '어려움', k: 'practice', alt: '{s} · 문법 포인트 카드 10장 눈으로 복습하기', altKind: 'read' },
        { t: '{s} · 배운 표현으로 문장 5개 직접 써보기', m: 15, p: 'desk', e: 'light', d: '보통', k: 'write', alt: '{s} · 배운 표현으로 문장 5개 머릿속으로 만들어 보기' },
      ],
    },
    {
      name: 'writing',
      re: /레포트|리포트|보고서|논문|에세이|글쓰기|작문|소논문|기획서|서평|감상문|작성/,
      steps: [
        { t: '{s} · 주제와 핵심 질문을 한 줄로 정하기', m: 15, p: 'any', e: 'light', d: '쉬움', k: 'write' },
        { t: '{s} · 참고자료 3개 찾아 핵심 문장 표시하기', m: 20, p: 'transit', e: 'focus', d: '보통', k: 'read' },
        { t: '{s} · 목차(서론-본론-결론) 뼈대 짜기', m: 20, p: 'desk', e: 'focus', d: '보통', k: 'write', alt: '{s} · 목차 아이디어를 음성 메모로 말해 두기', altKind: 'audio' },
        { t: '{s} · 본문 한 단락 집필하기', m: 25, p: 'desk', e: 'focus', d: '어려움', k: 'write', alt: '{s} · 쓸 내용을 머릿속으로 정리하며 핵심 문장 3개 떠올리기' },
      ],
    },
    {
      name: 'research',
      re: /팀플|조별|발표|ppt|프레젠테이션|자료조사|조사|프로젝트|기획/i,
      steps: [
        { t: '{s} · 조사 키워드 5개와 역할 분담 메모하기', m: 15, p: 'any', e: 'light', d: '쉬움', k: 'write' },
        { t: '{s} · 믿을 만한 자료 후보 5개 북마크하기', m: 20, p: 'transit', e: 'focus', d: '보통', k: 'read' },
        { t: '{s} · 자료별 핵심 수치·사례 3줄씩 요약하기', m: 25, p: 'desk', e: 'focus', d: '보통', k: 'write', alt: '{s} · 북마크한 자료 1개 훑어보며 핵심 표시하기' },
        { t: '{s} · 발표·공유용 슬라이드 뼈대 3장 만들기', m: 30, p: 'desk', e: 'focus', d: '보통', k: 'write', alt: '{s} · 팀원에게 보낼 진행 상황 메시지 정리하기' },
      ],
    },
    {
      name: 'study',
      re: /시험|기출|문제|오답|자격증|단원|공부|복습|암기|유통관리사|개념|강의|인강|중간고사|기말고사|퀴즈/,
      steps: [
        { t: '{s} · 핵심 개념 키워드 10개 훑어보기', m: 15, p: 'transit', e: 'light', d: '쉬움', k: 'read' },
        { t: '{s} · 이론 요약·강의를 음성으로 듣기', m: 25, p: 'transit', e: 'focus', d: '보통', k: 'audio' },
        { t: '{s} · 기출·예제 10문항 풀기', m: 30, p: 'desk', e: 'focus', d: '어려움', k: 'practice', alt: '{s} · O/X 퀴즈로 개념 점검하기', altKind: 'practice' },
        { t: '{s} · 틀린 문제 오답노트에 이유 한 줄씩 적기', m: 20, p: 'desk', e: 'light', d: '보통', k: 'write', alt: '{s} · 틀린 문제 번호만 체크하고 이유 떠올려 보기' },
      ],
    },
  ];

  const GENERIC_STEPS = [
    { t: '{s} · 해야 할 일을 3개 체크리스트로 쪼개기', m: 10, p: 'any', e: 'light', d: '쉬움', k: 'write' },
    { t: '{s} · 필요한 자료·준비물 찾아 모으기', m: 20, p: 'transit', e: 'focus', d: '보통', k: 'read' },
    { t: '{s} · 가장 중요한 부분 한 덩어리 먼저 끝내기', m: 30, p: 'desk', e: 'focus', d: '어려움', k: 'write', alt: '{s} · 진행 방법을 음성 메모로 정리하기', altKind: 'audio' },
    { t: '{s} · 결과를 점검하고 남은 일 정리하기', m: 15, p: 'desk', e: 'light', d: '쉬움', k: 'write', alt: '{s} · 남은 일을 한 줄씩 메모하기' },
  ];

  const shortSubject = (topic) => {
    const t = String(topic || '').trim().replace(/\s+/g, ' ');
    return t.length > 22 ? `${t.slice(0, 21)}…` : t;
  };

  function detectCategory(topic) {
    const found = CATEGORIES.find((c) => c.re.test(topic));
    return found ? { name: found.name, steps: found.steps } : { name: 'generic', steps: GENERIC_STEPS };
  }

  /**
   * 키워드 분석 기반 과제 쪼개기.
   * @returns {{title,minutes,place,energy,difficulty,kind}[]} 3~4개 미션
   */
  function smartSplit({ topic, deadline = '', place = 'any' }, now = new Date()) {
    const subject = shortSubject(topic);
    const cat = detectCategory(String(topic || ''));
    let steps = cat.steps.slice();
    const left = deadline ? daysUntil(deadline, now) : null;
    if (left !== null && left <= 1) steps = steps.slice(1); // 마감 임박: 워밍업 단계를 건너뛰고 3단계로 압축

    return steps.map((s) => {
      let title = s.t;
      let minutes = s.m;
      let placeOut = s.p;
      let energy = s.e;
      let difficulty = s.d;
      let kind = s.k;

      if (place === 'desk') {
        placeOut = 'desk';
      } else if (place === 'transit') {
        if (s.p === 'desk' && s.alt) {
          title = s.alt;
          minutes = Math.min(minutes, 20);
          energy = 'light';
          difficulty = '쉬움';
          kind = s.altKind || 'read';
        }
        placeOut = 'transit';
      }
      return {
        title: title.replace('{s}', subject),
        minutes,
        place: placeOut,
        energy,
        difficulty,
        kind,
      };
    });
  }

  return {
    DAY_NAMES,
    PLACE_LABEL,
    ENERGY_LABEL,
    COMMUTE_LABEL,
    KIND_LABEL,
    HANDS_FREE_KINDS,
    MINUTE_OPTIONS,
    DEFAULT_BUFFER,
    TEMPLATES,
    pad,
    dateKey,
    parseDateKey,
    addDays,
    mondayOf,
    weekKeys,
    daysUntil,
    uid,
    SAMPLE_VERSION,
    CLASS_TYPES,
    classMeta,
    emptyState,
    createSampleState,
    inferKind,
    smartSplit,
  };
})();
