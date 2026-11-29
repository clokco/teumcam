'use strict';

/**
 * storage.js
 * localStorage 기반 영구 저장소 + (선택) Supabase 클라우드 동기화.
 * 로컬 저장이 항상 먼저 일어나므로 비로그인/오프라인/Supabase 미설정이어도 앱은 그대로 동작한다.
 *
 * 인터페이스
 *   load() / save(state) / reset() / loadSample()
 *   getApiKey() / setApiKey(key) / clearApiKey()   ← API 키는 로컬 전용(클라우드로 업로드되지 않음)
 *   cloud.*  로그인(signUp/signIn/signOut), 초기 동기화(syncOnLogin), 자동 업로드(save 시 예약), checkRemote()
 */
const TeumStorage = (() => {
  // v2: 이전(v1)에 저장된 잘못된 샘플 데이터를 버리고 새 시간표가 즉시 반영되도록 키 버전을 올림
  const STATE_KEY = 'teumcam_v2:state';
  const API_KEY = 'teumcam_v2:geminiKey';
  const LEGACY_STATE_KEYS = ['teumcam:v1:state'];
  const LEGACY_API_KEY = 'teumcam:v1:geminiKey';
  const memory = {}; // localStorage 사용 불가 환경(시크릿 모드 등) 대비

  const read = (k) => {
    try {
      return window.localStorage.getItem(k);
    } catch (e) {
      return Object.prototype.hasOwnProperty.call(memory, k) ? memory[k] : null;
    }
  };
  const write = (k, v) => {
    try {
      window.localStorage.setItem(k, v);
    } catch (e) {
      memory[k] = v;
    }
  };
  const remove = (k) => {
    try {
      window.localStorage.removeItem(k);
    } catch (e) {
      delete memory[k];
    }
  };

  const isTime = (s) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(s || ''));
  const clampInt = (v, min, max, fallback) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  const str = (v, max) => String(v == null ? '' : v).slice(0, max);

  /** 저장된 값이 손상/구버전이어도 앱이 깨지지 않도록 정규화 */
  function normalize(raw) {
    const base = TeumData.emptyState();
    if (!raw || typeof raw !== 'object') return base;
    const arr = (v) => (Array.isArray(v) ? v : []);

    const c = raw.commute || {};
    base.commute = {
      toSchool: clampInt(c.toSchool, 0, 180, 30),
      fromSchool: clampInt(c.fromSchool, 0, 180, 30),
      mode: ['transit', 'car', 'walk'].includes(c.mode) ? c.mode : 'transit',
      remoteOnCampus: c.remoteOnCampus === true,
    };

    base.classes = arr(raw.classes)
      .filter((x) => x && Number.isInteger(x.day) && x.day >= 0 && x.day <= 6 && isTime(x.start) && isTime(x.end))
      .map((x) => {
        const meta = TeumData.classMeta({ ...x, name: str(x.name, 60) });
        return { id: str(x.id || TeumData.uid('c'), 60), day: x.day, name: meta.name.slice(0, 40), start: x.start, end: x.end, type: meta.type, delivery: meta.delivery };
      });

    base.tasks = arr(raw.tasks)
      .filter((x) => x && typeof x.title === 'string' && x.title.trim())
      .map((x) => ({
        id: str(x.id || TeumData.uid('t'), 60),
        title: str(x.title, 120),
        minutes: clampInt(x.minutes, 5, 120, 20),
        place: ['transit', 'desk', 'any'].includes(x.place) ? x.place : 'any',
        energy: x.energy === 'light' ? 'light' : 'focus',
        kind: ['read', 'audio', 'write', 'practice', 'rest'].includes(x.kind) ? x.kind : TeumData.inferKind(x.title),
        due: TeumData.parseDateKey(x.due) ? x.due : '',
        done: !!x.done,
        doneAt: Number.isFinite(x.doneAt) ? x.doneAt : null,
        source: str(x.source, 20),
        group: str(x.group, 80),
        tip: str(x.tip, 100),
        createdAt: Number.isFinite(x.createdAt) ? x.createdAt : Date.now(),
      }));

    base.logs = arr(raw.logs)
      .filter((x) => x && Number(x.minutes) > 0 && TeumData.parseDateKey(x.date))
      .map((x) => ({
        id: str(x.id || TeumData.uid('l'), 60),
        date: x.date,
        minutes: clampInt(x.minutes, 1, 600, 1),
        title: str(x.title, 120),
        blockType: x.blockType === 'commute' ? 'commute' : 'gap',
        ts: Number.isFinite(x.ts) ? x.ts : Date.now(),
        sample: !!x.sample,
      }));

    const s = raw.settings || {};
    base.settings = {
      mode: s.mode === 'light' ? 'light' : 'focus',
      bufferMin: clampInt(s.bufferMin, 10, 90, TeumData.DEFAULT_BUFFER),
      demoHidden: s.demoHidden === true,
    };

    // 공강 토글(식사·이동 버퍼 / 휴식): 형식이 맞는 항목만 유지하고, 지난 날짜의 '하루짜리 휴식'은 정리
    const todayKey = TeumData.dateKey(new Date());
    const prefs = {};
    Object.entries(raw.gapPrefs && typeof raw.gapPrefs === 'object' ? raw.gapPrefs : {})
      .slice(0, 200)
      .forEach(([k, v]) => {
        if (!/^d[0-6]:\d{1,4}-\d{1,4}$/.test(k) || !v || typeof v !== 'object') return;
        const rest = TeumData.parseDateKey(v.rest) && v.rest >= todayKey ? v.rest : '';
        const buffer = v.buffer === true;
        if (buffer || rest) prefs[k] = { buffer, rest };
      });
    base.gapPrefs = prefs;
    base.sampleLoaded = !!raw.sampleLoaded;
    base.sampleVersion = Number.isFinite(raw.sampleVersion) ? raw.sampleVersion : 0;
    return base;
  }

  /** v1 잔여 데이터 정리: 잘못된 옛 상태는 삭제, API 키는 사용자 자산이므로 v2로 옮긴다 */
  function cleanupLegacy() {
    LEGACY_STATE_KEYS.forEach(remove);
    const oldKey = read(LEGACY_API_KEY);
    if (oldKey) {
      if (!read(API_KEY)) write(API_KEY, oldKey);
      remove(LEGACY_API_KEY);
    }
  }

  /* ================= 클라우드 동기화 (Supabase, 선택 기능) =================
   * 로그인하지 않았거나 Supabase 설정이 없으면 이 모듈은 아무 일도 하지 않고, 모든 동작은 localStorage만 사용한다.
   * 모든 공개 메서드는 throw 하지 않고 { ok, error } 형태로 결과를 돌려준다.
   * 서버에는 앱 상태(state)만 올라가며, Gemini API 키 등 로컬 비밀값은 절대 업로드하지 않는다. */
  const cloud = (() => {
    const TABLE = 'teumcam_states';
    const OWNER_KEY = 'teumcam_v2:cloudOwner'; // 이 브라우저의 로컬 데이터가 마지막으로 동기화된 계정
    const BACKUP_KEY = 'teumcam_v2:localBackup'; // 클라우드 데이터로 덮어쓰기 직전의 로컬 백업
    const PUSH_DELAY_MS = 700;
    const MAX_AUTO_RETRY = 5;

    let client; // undefined: 아직 확인 전 / null: 사용 불가
    let user = null; // { id, email }
    let status = 'off'; // 'off' | 'syncing' | 'synced' | 'error'
    let lastError = '';
    let ready = false; // 로그인 직후 초기 동기화(pull)가 끝나기 전에는 업로드하지 않는다
    let syncing = null;
    let dirtyBeforeReady = false;
    let pending = null;
    let timer = null;
    let retryTimer = null;
    let chain = Promise.resolve();
    let busy = false;
    let fails = 0;
    let lastRemoteAt = '';
    let subscribed = false;
    const statusCbs = [];
    const authCbs = [];

    const emit = (list, arg) => list.forEach((cb) => {
      try { cb(arg); } catch (e) { /* 리스너 오류가 동기화를 막지 않게 */ }
    });
    const setStatus = (s) => {
      status = s;
      emit(statusCbs, { status: s, error: lastError });
    };

    function getClient() {
      if (client !== undefined) return client;
      try {
        client = (typeof TeumSupabase !== 'undefined' && TeumSupabase && TeumSupabase.client) || null;
      } catch (e) {
        client = null;
      }
      return client;
    }
    const configStatus = () => {
      if (getClient()) return 'ok';
      try {
        return (typeof TeumSupabase !== 'undefined' && TeumSupabase && TeumSupabase.status) || 'missing';
      } catch (e) {
        return 'missing';
      }
    };

    /* ----- 메시지 ----- */
    function authMessage(err) {
      const msg = String((err && (err.message || err.error_description)) || '');
      const code = String((err && err.code) || '');
      const st = err && err.status;
      if (code === 'invalid_credentials' || /invalid login credentials/i.test(msg)) return '이메일 또는 비밀번호가 올바르지 않아요.';
      if (code === 'email_not_confirmed' || /email not confirmed/i.test(msg)) return '이메일 인증이 아직이에요. 받은 메일의 링크를 눌러 인증해 주세요.';
      if (code === 'user_already_exists' || /already registered/i.test(msg)) return '이미 가입된 이메일이에요. 로그인해 주세요.';
      if (code === 'weak_password' || /password should be/i.test(msg)) return '비밀번호가 너무 약해요. 6자 이상으로 설정해 주세요.';
      if (code === 'over_email_send_rate_limit' || code === 'over_request_rate_limit' || st === 429 || /rate limit/i.test(msg)) return '요청이 너무 많아요. 잠시 후 다시 시도해 주세요.';
      if (code === 'email_address_invalid' || /invalid.*email|email.*invalid/i.test(msg)) return '이메일 형식을 확인해 주세요.';
      if (code === 'signup_disabled' || /signups not allowed/i.test(msg)) return '지금은 회원가입이 닫혀 있어요.';
      if (/failed to fetch|network|fetch failed/i.test(msg)) return '네트워크에 연결할 수 없어요. 연결을 확인해 주세요.';
      return '요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.';
    }
    function syncMessage(err) {
      const msg = String((err && err.message) || '');
      const code = String((err && err.code) || '');
      if (code === '42P01' || code === 'PGRST205' || /does not exist|schema cache/i.test(msg)) return '클라우드 테이블(teumcam_states)이 없어요. SQL을 실행했는지 확인해 주세요.';
      if (code === '42501' || /row-level security|permission denied|jwt/i.test(msg)) return '권한 오류예요. 다시 로그인하거나 RLS 정책을 확인해 주세요.';
      if (/failed to fetch|network|fetch failed/i.test(msg)) return '네트워크에 연결할 수 없어요. 연결되면 자동으로 다시 시도해요.';
      return '클라우드 저장에 실패했어요. 로컬에는 안전하게 저장돼 있어요.';
    }
    const notConfigured = () => ({
      ok: false,
      error: configStatus() === 'missing' ? '클라우드 로그인이 아직 설정되지 않았어요.' : '클라우드 설정을 확인해 주세요. (supabaseConfig.js)',
    });

    /* ----- 로컬 상태 헬퍼 ----- */
    function readLocal() {
      const t = read(STATE_KEY);
      if (!t) return null;
      try { return normalize(JSON.parse(t)); } catch (e) { return null; }
    }
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    /** 비어 있지 않고, 손대지 않은 기본 샘플도 아닌(=사용자가 만든/수정한) 로컬 데이터인가 */
    const meaningful = (st) => {
      if (!st || (!st.classes.length && !st.tasks.length && !st.logs.length)) return false;
      try {
        return !same(st, normalize(TeumData.createSampleState(new Date())));
      } catch (e) {
        return true;
      }
    };
    const usable = (s) => !!s && typeof s === 'object' && (Array.isArray(s.classes) || Array.isArray(s.tasks) || (s.commute && typeof s.commute === 'object'));
    function backup(st, reason) {
      try { write(BACKUP_KEY, JSON.stringify({ ts: Date.now(), reason, state: st })); } catch (e) { /* 백업 실패는 무시 */ }
    }

    /* ----- 서버 I/O (본인 행만: RLS + 명시적 user_id 필터) ----- */
    async function pull(c, u) {
      const { data, error } = await c.from(TABLE).select('state, updated_at').eq('user_id', u.id).maybeSingle();
      if (error) throw error;
      if (!data || !usable(data.state)) return { found: false };
      return { found: true, state: data.state, updatedAt: data.updated_at || '' };
    }
    async function push(c, u, st) {
      const payload = JSON.parse(JSON.stringify(normalize(st))); // 순수 JSON (API 키 등 state 밖 값은 포함되지 않음)
      const { data, error } = await c.from(TABLE).upsert({ user_id: u.id, state: payload }, { onConflict: 'user_id' }).select('updated_at').maybeSingle();
      if (error) throw error;
      return (data && data.updated_at) || '';
    }

    /* ----- 세션 ----- */
    function clearTimers() {
      if (timer) clearTimeout(timer);
      if (retryTimer) clearTimeout(retryTimer);
      timer = null;
      retryTimer = null;
    }
    function resetSession() {
      user = null;
      ready = false;
      pending = null;
      dirtyBeforeReady = false;
      fails = 0;
      lastError = '';
      lastRemoteAt = '';
      clearTimers();
      setStatus('off');
    }
    /** 새 사용자를 받아들인다. 사용자가 바뀌었으면 true */
    function adoptUser(u) {
      const next = { id: String(u.id), email: String(u.email || '') };
      if (user && user.id === next.id) {
        user = next;
        return false;
      }
      resetSession();
      user = next;
      setStatus('syncing');
      return true;
    }
    function handleAuthEvent(event, session) {
      try {
        if (event === 'SIGNED_OUT') {
          if (user) {
            resetSession();
            emit(authCbs, { type: 'signed-out', external: true });
          }
        } else if (session && session.user && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'USER_UPDATED')) {
          if (adoptUser(session.user)) emit(authCbs, { type: 'signed-in', user: { ...user } });
        }
      } catch (e) { /* 인증 이벤트 처리 오류는 앱을 멈추지 않는다 */ }
    }

    /* ----- 로그인 직후 초기 동기화 ----- */
    async function doInitialSync(u) {
      const c = getClient();
      const remote = await pull(c, u);
      if (!user || user.id !== u.id) return { ok: false, error: 'cancelled' };
      const owner = read(OWNER_KEY);
      const foreign = !!owner && owner !== u.id; // 이 브라우저의 로컬 데이터는 다른 계정 것
      const local = readLocal();

      if (remote.found) {
        const remoteState = normalize(remote.state);
        if (dirtyBeforeReady && !foreign && local) {
          // 동기화가 끝나기 전에 사용자가 이미 수정함 → 방금 한 수정이 최신이므로 로컬 우선, 서버 원본은 백업
          if (!same(local, remoteState)) backup(remoteState, 'remote-before-local-overwrite');
          ready = true;
          dirtyBeforeReady = false;
          write(OWNER_KEY, u.id);
          pending = local;
          await flushNow();
          return { ok: true, source: 'local-wins', state: local, changed: false };
        }
        const changed = !local || !same(local, remoteState);
        let backedUp = false;
        if (changed && meaningful(local)) {
          backup(local, 'local-before-cloud-load');
          backedUp = true;
        }
        write(STATE_KEY, JSON.stringify(remoteState));
        write(OWNER_KEY, u.id);
        lastRemoteAt = remote.updatedAt;
        ready = true;
        dirtyBeforeReady = false;
        fails = 0;
        lastError = '';
        setStatus('synced');
        return { ok: true, source: 'cloud', state: remoteState, changed, backedUp };
      }

      // 서버에 데이터가 없는 최초 로그인 → 현재 로컬 데이터를 업로드 (다른 계정의 로컬 데이터는 올리지 않고 샘플로 시작)
      const replaced = foreign || !local;
      const st = replaced ? TeumData.createSampleState(new Date()) : local;
      if (replaced) write(STATE_KEY, JSON.stringify(st));
      const at = await push(c, u, st);
      if (!user || user.id !== u.id) return { ok: false, error: 'cancelled' };
      write(OWNER_KEY, u.id);
      lastRemoteAt = at;
      ready = true;
      dirtyBeforeReady = false;
      fails = 0;
      lastError = '';
      setStatus('synced');
      return { ok: true, source: 'local-uploaded', state: st, changed: replaced };
    }

    function syncOnLogin() {
      if (!user) return Promise.resolve({ ok: false, error: 'not-signed-in' });
      if (syncing) return syncing;
      if (ready) return Promise.resolve({ ok: true, noop: true });
      const u = user;
      setStatus('syncing');
      syncing = (async () => {
        try {
          return await doInitialSync(u);
        } catch (e) {
          if (user && user.id === u.id) {
            lastError = syncMessage(e);
            setStatus('error');
          }
          return { ok: false, error: lastError || syncMessage(e) };
        }
      })().then((r) => { syncing = null; return r; }, (e) => { syncing = null; throw e; });
      return syncing;
    }

    /* ----- 변경 사항 업로드 (디바운스 + 직렬화 + 자동 재시도) ----- */
    async function flushNow() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (!user || !ready) return { ok: false, error: 'not-ready' };
      if (!pending) return { ok: status !== 'error' };
      const u = user;
      const snapshot = pending;
      pending = null;
      busy = true;
      let okPush = false;
      try {
        lastRemoteAt = (await push(getClient(), u, snapshot)) || lastRemoteAt;
        okPush = true;
      } catch (e) {
        if (!pending) pending = snapshot;
        lastError = syncMessage(e);
      }
      busy = false;
      if (!user || user.id !== u.id) return { ok: false, error: 'cancelled' };
      if (!okPush) {
        fails += 1;
        setStatus('error');
        if (fails <= MAX_AUTO_RETRY) retryTimer = setTimeout(() => { flush(); }, Math.min(30000, 3000 * (2 ** (fails - 1))));
        return { ok: false, error: lastError };
      }
      fails = 0;
      lastError = '';
      if (pending) {
        timer = setTimeout(() => { flush(); }, PUSH_DELAY_MS);
        setStatus('syncing');
      } else setStatus('synced');
      return { ok: true };
    }
    const flush = () => {
      chain = chain.then(flushNow, flushNow);
      return chain;
    };

    /** TeumStorage.save()가 호출: 로그인 상태에서만 업로드 예약 */
    function queue(st) {
      if (!user) return;
      if (!ready) {
        dirtyBeforeReady = true;
        return;
      }
      pending = st;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { flush(); }, PUSH_DELAY_MS);
      setStatus('syncing');
    }

    return {
      /** 클라이언트 주입(테스트/수동 설정용) */
      useClient(c) {
        client = c || null;
        subscribed = false; // 새 클라이언트는 인증 이벤트를 다시 구독해야 한다
      },
      available: () => !!getClient(),
      configStatus,
      currentUser: () => (user ? { ...user } : null),
      getStatus: () => status,
      getError: () => lastError,
      isReady: () => ready,
      getBackup() {
        try { return JSON.parse(read(BACKUP_KEY) || 'null'); } catch (e) { return null; }
      },
      onStatus(cb) { if (typeof cb === 'function') statusCbs.push(cb); },
      onAuth(cb) { if (typeof cb === 'function') authCbs.push(cb); },

      /** 저장된 세션 복원 + 인증 이벤트 구독. 로그인 중이면 사용자 반환 */
      async init() {
        const c = getClient();
        if (!c) return null;
        try {
          const { data } = await c.auth.getSession();
          if (data && data.session && data.session.user) adoptUser(data.session.user);
        } catch (e) { /* 세션 복원 실패 → 비로그인(로컬 모드) */ }
        if (!subscribed) {
          subscribed = true;
          try {
            // 콜백 안에서 곧바로 supabase를 다시 호출하면 교착될 수 있어 setTimeout으로 분리
            c.auth.onAuthStateChange((event, session) => {
              setTimeout(() => { if (getClient() === c) handleAuthEvent(event, session); }, 0);
            });
          } catch (e) { subscribed = false; }
        }
        return user ? { ...user } : null;
      },
      async signUp(email, password) {
        const c = getClient();
        if (!c) return notConfigured();
        try {
          const { data, error } = await c.auth.signUp({ email, password });
          if (error) return { ok: false, error: authMessage(error) };
          if (data && data.session && data.session.user) {
            adoptUser(data.session.user);
            return { ok: true, signedIn: true };
          }
          if (data && data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
            return { ok: false, error: '이미 가입된 이메일이에요. 로그인해 주세요.' };
          }
          return { ok: true, signedIn: false, needsConfirm: true };
        } catch (e) {
          return { ok: false, error: authMessage(e) };
        }
      },
      async signIn(email, password) {
        const c = getClient();
        if (!c) return notConfigured();
        try {
          const { data, error } = await c.auth.signInWithPassword({ email, password });
          if (error) return { ok: false, error: authMessage(error) };
          const u = data && (data.user || (data.session && data.session.user));
          if (!u) return { ok: false, error: authMessage(null) };
          adoptUser(u);
          return { ok: true };
        } catch (e) {
          return { ok: false, error: authMessage(e) };
        }
      },
      /** 로그아웃: 대기 중인 변경을 먼저 올리고(최대 3초), 로컬 모드로 복귀. 로컬 데이터는 그대로 유지 */
      async signOut() {
        const c = getClient();
        if (user && ready && pending) {
          let t = null;
          try {
            await Promise.race([flush(), new Promise((r) => { t = setTimeout(r, 3000); })]);
          } catch (e) { /* 업로드 실패해도 로그아웃은 진행 (로컬에는 저장돼 있음) */ }
          if (t) clearTimeout(t);
        }
        resetSession();
        if (c) {
          try { await c.auth.signOut({ scope: 'local' }); } catch (e) { /* 세션은 이미 비워짐 */ }
        }
        return { ok: true };
      },
      syncOnLogin,
      flush,
      /** 다른 기기에서 바뀐 내용 확인 (대기 중인 로컬 변경이 없을 때만) */
      async checkRemote() {
        if (!user || !ready || syncing || busy || pending || timer) return { ok: true, changed: false, skipped: true };
        const u = user;
        try {
          const remote = await pull(getClient(), u);
          if (!user || user.id !== u.id || pending || timer || busy) return { ok: true, changed: false, skipped: true };
          if (!remote.found || (remote.updatedAt && remote.updatedAt === lastRemoteAt)) return { ok: true, changed: false };
          const st = normalize(remote.state);
          lastRemoteAt = remote.updatedAt;
          const local = readLocal();
          if (local && same(local, st)) return { ok: true, changed: false };
          write(STATE_KEY, JSON.stringify(st));
          setStatus('synced');
          return { ok: true, changed: true, state: st };
        } catch (e) {
          return { ok: false, error: syncMessage(e) }; // 조용히 실패 (상태 배지는 건드리지 않음)
        }
      },
      queue,
    };
  })();

  /** 로컬 저장 + (로그인 상태면) 클라우드 업로드 예약 */
  function persist(st) {
    write(STATE_KEY, JSON.stringify(st));
    try { cloud.queue(st); } catch (e) { /* 클라우드 문제로 로컬 저장이 막히면 안 된다 */ }
  }

  return {
    cloud,
    /**
     * 저장된 데이터가 없는 첫 접속(또는 손상된 데이터)이면 체험용 샘플 시간표를 자동으로 채워 저장한다.
     * 사용자가 '새로 시작'/'전체 초기화'를 눌러 비운 상태는 그대로 유지한다.
     */
    async load() {
      cleanupLegacy();
      const text = read(STATE_KEY);
      if (text) {
        try {
          const st = normalize(JSON.parse(text));
          // 손대지 않은 구버전 샘플은 최신 샘플로 교체 (직접 수정/비운 데이터는 그대로 유지)
          if (!(st.sampleLoaded && st.sampleVersion !== TeumData.SAMPLE_VERSION)) return st;
        } catch (e) {
          /* 손상 → 아래에서 샘플로 복구 */
        }
      }
      const sample = TeumData.createSampleState(new Date());
      write(STATE_KEY, JSON.stringify(sample));
      return sample;
    },
    /** 시간표·할 일을 비우고 샘플이 만든 가짜 완료 기록만 제거 (통학 설정·직접 완료한 기록·API 키는 유지) */
    async startFresh(state) {
      const fresh = {
        ...state,
        classes: [],
        tasks: [],
        gapPrefs: {},
        logs: state.logs.filter((l) => !l.sample),
        sampleLoaded: false,
      };
      persist(fresh);
      return fresh;
    },
    async save(state) {
      persist(state);
      return true;
    },
    async reset() {
      const fresh = TeumData.emptyState();
      persist(fresh);
      return fresh;
    },
    async loadSample() {
      const sample = TeumData.createSampleState(new Date());
      persist(sample);
      return sample;
    },
    async getApiKey() {
      return read(API_KEY) || '';
    },
    async setApiKey(key) {
      write(API_KEY, String(key || '').trim());
      return true;
    },
    async clearApiKey() {
      remove(API_KEY);
      return true;
    },
    isEmpty(state) {
      return !state.classes.length && !state.tasks.length && !state.logs.length;
    },
    normalize,
  };
})();
