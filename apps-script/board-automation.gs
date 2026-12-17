/**
 * 업무 보드 자동화 (Google Apps Script) - 이 파일 하나가 전부다.
 *   1부 공통: 보드(Firestore) 읽기/쓰기, 트리거 설치
 *   2부 FLEX 결재 메일 → "N월 FLEX 결재" 카드
 *   3부 월별 자금 집행 + 세금계산서 메일 → "N월 자금 집행 건" 카드
 *   4부 매달 1일 → "N월 AI 시트 확정" 카드 (Claude Team / ChatGPT Business, 청구일 2영업일 전 기한)
 *       (4부는 fundDaily 안에서 같이 돈다 - 트리거를 다시 설치할 필요 없음)
 *
 * 설치 (회사 Google 계정 - FLEX/세금계산서 메일을 받는 @111percent.net 계정)
 *   1. script.google.com > 새 프로젝트 > 기본 내용 지우고 이 파일 전체를 붙여넣기
 *      (업데이트할 때도 똑같이: 전체 선택 → 지우기 → 새 내용 붙여넣기 → 저장. 설정/트리거는 그대로 유지됨)
 *   2. 프로젝트 설정 > 시간대 "(GMT+09:00) 서울"
 *   3. 프로젝트 설정 > 스크립트 속성에 BOARD_CODE 추가
 *      값 = 업무 보드 하단 "동기화" > "코드만 복사"로 복사한 코드.
 *      (코드는 보드 전체 읽기/쓰기 권한이라 이 파일이나 저장소에 절대 적지 말 것)
 *   4. 미리보기: flexDryRun, fundDryRun(자금 집행 + AI 시트) 실행 → 실행 로그 확인 (보드에는 아무것도 안 씀)
 *   5. installTriggers 1회 실행 → FLEX 10분마다, 자금 집행(카드·세금계산서·날짜) 1시간마다
 */

const BOARD = {
  projectId: 'chmin-board',
  // board-core.js에 이미 공개돼 있는 웹 API 키 (Firebase 웹 키는 비밀이 아님 - 접근 통제는 BOARD_CODE가 한다)
  apiKey: 'AIzaSyBBvLZknkFUSvbtTyNdxFJInEBb2a8kWs0',
  assignee: 'simba'
};

function installTriggers() {
  const handlers = ['syncFlexToBoard', 'fundDaily'];
  ScriptApp.getProjectTriggers()
    .filter(t => handlers.indexOf(t.getHandlerFunction()) !== -1)
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncFlexToBoard').timeBased().everyMinutes(10).create();
  ScriptApp.newTrigger('fundDaily').timeBased().everyHours(1).create();
  Logger.log('트리거 설치 완료: syncFlexToBoard 10분마다, fundDaily 1시간마다');
}

function boardCode_() {
  const code = PropertiesService.getScriptProperties().getProperty('BOARD_CODE');
  if (!code) throw new Error('스크립트 속성 BOARD_CODE가 없습니다 (파일 맨 위 설치 3번 참고)');
  return code;
}

function docUrl_(code) {
  return 'https://firestore.googleapis.com/v1/projects/' + BOARD.projectId +
    '/databases/(default)/documents/boards/' + encodeURIComponent(code) + '?key=' + BOARD.apiKey;
}

/** 보드 문서를 읽어서 tasks를 [{id, ...}] 배열로 돌려준다 (읽기 전용 미리보기용). */
function readBoardTasks_() {
  return readBoard_(boardCode_()).list;
}

function readBoard_(code) {
  const res = UrlFetchApp.fetch(docUrl_(code), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('보드 읽기 실패 ' + res.getResponseCode() + ': ' + res.getContentText());
  const docJson = JSON.parse(res.getContentText());
  const data = decode_({ mapValue: { fields: docJson.fields || {} } });
  const tasks = data.tasks && typeof data.tasks === 'object' && !Array.isArray(data.tasks) ? data.tasks : null;
  if (!tasks) throw new Error('보드 데이터 형식이 예상과 다릅니다 (tasks가 map이 아님) - 보드를 한 번 열어 마이그레이션 후 다시 시도');
  return { updateTime: docJson.updateTime, list: Object.keys(tasks).map(id => Object.assign({ id: id }, tasks[id])) };
}

/**
 * 보드를 읽고 → mutator(list)가 카드를 고치거나 추가한 뒤 "바뀐 카드 배열"을 돌려주면 → 그 카드들만
 * tasks.`<id>` 필드 단위로 저장한다 (보드 앱과 같은 방식이라 다른 카드는 건드리지 않음).
 * 읽은 뒤 누가 보드를 고쳤으면(updateTime 불일치) 다시 읽어서 mutator를 다시 돌린다 - 그래서 mutator는
 * 넘겨받은 list만 고치고, 바깥 상태는 성공한 뒤에 갱신해야 한다.
 * 반환값: 저장한 카드 수.
 */
function mutateBoard_(mutator) {
  const code = boardCode_();
  for (let attempt = 0; attempt < 4; attempt++) {
    const board = readBoard_(code);
    const changed = mutator(board.list) || [];
    if (!changed.length) return 0;

    let url = docUrl_(code) + '&updateMask.fieldPaths=savedAt' +
      '&currentDocument.updateTime=' + encodeURIComponent(board.updateTime);
    const body = { fields: { tasks: { mapValue: { fields: {} } }, savedAt: encode_(Date.now()) } };
    changed.forEach(task => {
      url += '&updateMask.fieldPaths=' + encodeURIComponent('tasks.`' + task.id + '`');
      body.fields.tasks.mapValue.fields[task.id] = encode_(task);
    });
    const put = UrlFetchApp.fetch(url, {
      method: 'patch',
      contentType: 'application/json',
      payload: JSON.stringify(body),
      muteHttpExceptions: true
    });
    const status = put.getResponseCode();
    if (status === 200) return changed.length;
    if ((status === 400 || status === 409 || status === 412) &&
        /FAILED_PRECONDITION|ABORTED|updateTime|precondition/i.test(put.getContentText())) {
      Utilities.sleep(1000 + 1000 * attempt); // 그 사이 누가 보드를 고쳤음 → 다시 읽어서 재시도
      continue;
    }
    throw new Error('보드 쓰기 실패 ' + status + ': ' + put.getContentText());
  }
  throw new Error('보드가 계속 바뀌는 중이라 4번 재시도 후 포기 - 다음 실행 때 다시 시도합니다');
}

/** 심바의 카드 중 제목이 정확히 title인 것. includeDone=false면 완료된 카드는 제외. */
function findMyTask_(list, title, includeDone) {
  return list.find(t => t.assignee === BOARD.assignee && (includeDone || t.status !== 'done') &&
    String(t.title || '').trim() === title) || null;
}

/**
 * 매달 만드는 카드("12월 자금 집행 건" 등)를 찾는다. 제목에 연도가 없고 완료된 카드도 보드에 계속 남으므로,
 * 완료된 카드는 최근 200일 안에 고친 것만 이번 달 카드로 본다 (작년 같은 달 카드와 헷갈리지 않게).
 */
function findMonthCard_(list, title) {
  const recent = Date.now() - 200 * 86400000;
  return list.find(t => t.assignee === BOARD.assignee && String(t.title || '').trim() === title &&
    (t.status !== 'done' || (Number(t.updatedAt) || 0) > recent)) || null;
}

/** 제목이 titleRe인 완료 안 된 카드마다, 체크 안 된 하위 항목 중 가장 이른 날짜(앞 6자리)를 toDate로 바꿔 카드 날짜로. */
function syncCardDates_(list, titleRe, toDate, mark) {
  list.forEach(t => {
    if (t.assignee !== BOARD.assignee || t.status === 'done' || !titleRe.test(String(t.title || '').trim())) return;
    const first = (Array.isArray(t.subtasks) ? t.subtasks : [])
      .filter(s => !s.done)
      .map(s => parseYymmdd_(s.text))
      .filter(Boolean)
      .sort((a, b) => a - b)[0];
    const want = first ? iso_(toDate(first)) : '';
    if ((t.date || '') !== want) {
      t.date = want;
      mark(t);
    }
  });
}

/** 고정 칸 맨 위에 새 카드를 만들어 list에 넣고 돌려준다. */
function newPinnedTask_(list, title, categoryId, notes) {
  const pinnedOrders = list.filter(t => t.status === 'pinned').map(t => Number(t.order) || 0);
  const task = {
    id: Utilities.getUuid(),
    title: title,
    category: categoryId,
    assignee: BOARD.assignee,
    date: '',
    notes: notes || '',
    status: 'pinned',
    order: (pinnedOrders.length ? Math.min.apply(null, pinnedOrders) : Date.now()) - 1,
    subtasks: [],
    updatedAt: Date.now()
  };
  list.push(task);
  return task;
}

function newSubtask_(text) {
  return { id: Utilities.getUuid(), text: text, done: false };
}

function decode_(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decode_);
  if ('mapValue' in v) {
    const out = {};
    const f = v.mapValue.fields || {};
    Object.keys(f).forEach(k => { out[k] = decode_(f[k]); });
    return out;
  }
  return null;
}

// 웹 SDK와 같은 규칙: 안전한 정수 → integerValue, 그 외 숫자 → doubleValue
function encode_(x) {
  if (x === null || x === undefined) return { nullValue: null };
  if (typeof x === 'string') return { stringValue: x };
  if (typeof x === 'boolean') return { booleanValue: x };
  if (typeof x === 'number') return Number.isSafeInteger(x) ? { integerValue: String(x) } : { doubleValue: x };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(encode_) } };
  const fields = {};
  Object.keys(x).forEach(k => { fields[k] = encode_(x[k]); });
  return { mapValue: { fields: fields } };
}


// ============================================================================
// 2부. FLEX 결재
// ============================================================================

/**
 * FLEX 결재 알림 메일 → 업무 보드 "N월 FLEX 결재" 카드의 하위 항목으로 자동 등록.
 * (설치는 이 파일 맨 위 참고)
 *
 * FLEX Open API에는 결재 문서 조회가 없어서(2026-12 기준), FLEX가 보내는 알림 메일을 트리거로 쓴다.
 *
 *   - 최근 3일 FLEX 메일 중 제목이 "…님의 '양식' 승인이 진행 중이에요" / "승인을 요청" 류이고,
 *     양식이 FORMS 중 하나인 것만 고른다. 댓글/완료/반려/취소 메일은 무시.
 *   - 같은 문서(신청자 + 문서 제목)는 한 번만 등록 (참조 메일 + 내 차례 메일이 둘 다 와도 1줄).
 *   - 메일 받은 달의 "N월 FLEX 결재" 카드(심바, 완료 안 된 것)에 "YYMMDD 신청자 · 문서 제목"을 추가.
 *     그달 카드가 없으면(= 그달 첫 대상 메일) 고정 칸 맨 위에 결재·승인 카테고리로 새로 만든다.
 *     12/31 메일이 1/1에 처리돼도 메일 날짜(한국 시간) 기준이라 12월 카드로 간다.
 *   - 체크/완료는 사람이 보드에서 직접 한다.
 */

const FLEX = {
  cardTitle: month => month + '월 FLEX 결재', // month: 1~12
  categoryId: 'cat-approve', // 결재·승인
  searchQuery: 'from:flex subject:승인 newer_than:3d',
  // 공백을 모두 뺀 문서 제목에 대해 검사한다 ("구매 / 사용 신청서" → "구매/사용신청서")
  forms: [
    /구매\/사용신청서/,
    /업무용장비교체신청서/,
    /명함신청서/,
    /사원증재발급신청서/,
    /AI\(.*?\)사용신청서/ // AI(Claude/ChatGPT) 사용신청서, AI(Claude) 사용신청서_하이페라_… 등
  ],
  includeSubject: /승인이\s*진행\s*중|승인을\s*요청|승인\s*요청|결재를\s*요청|결재\s*요청/,
  excludeSubject: /댓글|완료|반려|취소|회수/,
  seenProp: 'FLEX_SEEN_KEYS',
  seenKeyLimit: 1000
};

/** 트리거가 호출하는 본 함수 */
function syncFlexToBoard() {
  runFlex_(false);
}

/** 보드에 쓰지 않고, 잡히는 메일과 등록될 문구만 로그로 확인 */
function flexDryRun() {
  runFlex_(true);
}

function runFlex_(dry) {
  const props = PropertiesService.getScriptProperties();
  const seen = JSON.parse(props.getProperty(FLEX.seenProp) || '[]');
  const seenSet = new Set(seen);

  const found = collectFlexMails_();
  const fresh = found.filter(item => !seenSet.has(item.key));

  found.forEach(item => Logger.log((seenSet.has(item.key) ? '[이미 등록] ' : '[신규] ') +
    '[' + FLEX.cardTitle(item.month) + '] ' + item.text + '   ← ' + item.subject));
  if (!found.length) Logger.log('FLEX 대상 메일 없음 (검색: ' + FLEX.searchQuery + ')');
  if (dry || !fresh.length) return;

  let added = 0;
  mutateBoard_(list => {
    added = 0;
    const changed = [];
    // 오래된 달부터 처리 → 새로 만들어지는 카드는 최신 달이 맨 위에 온다
    const months = [];
    fresh.forEach(item => { if (months.indexOf(item.month) === -1) months.push(item.month); });
    months.forEach(month => {
      const title = FLEX.cardTitle(month);
      const task = findMyTask_(list, title, false) || newPinnedTask_(list, title, FLEX.categoryId);
      if (!Array.isArray(task.subtasks)) task.subtasks = [];
      const existingTexts = new Set(task.subtasks.map(s => s.text));
      let addedHere = 0;
      fresh.filter(item => item.month === month).forEach(item => {
        if (existingTexts.has(item.text)) return;
        task.subtasks.push(newSubtask_(item.text));
        existingTexts.add(item.text);
        addedHere++;
      });
      if (addedHere) {
        task.updatedAt = Date.now();
        changed.push(task);
        added += addedHere;
      }
    });
    return changed;
  });
  fresh.forEach(item => seen.push(item.key));
  props.setProperty(FLEX.seenProp, JSON.stringify(seen.slice(-FLEX.seenKeyLimit)));
  Logger.log('FLEX: 보드에 ' + added + '건 추가');
}

/** 최근 FLEX 메일에서 등록 대상만 뽑는다. 오래된 것부터 정렬해서 반환. */
function collectFlexMails_() {
  const threads = GmailApp.search(FLEX.searchQuery, 0, 100);
  const byKey = {};
  threads.forEach(thread => {
    thread.getMessages().forEach(msg => {
      const subject = msg.getSubject() || '';
      if (!FLEX.includeSubject.test(subject) || FLEX.excludeSubject.test(subject)) return;
      const parsed = parseFlexSubject_(subject);
      if (!parsed) return;
      const normTitle = parsed.title.replace(/\s+/g, '');
      if (!FLEX.forms.some(re => re.test(normTitle))) return;
      const key = parsed.requester + '|' + normTitle;
      const date = msg.getDate();
      if (byKey[key] && byKey[key].date <= date) return; // 같은 문서는 가장 먼저 온 메일 기준
      byKey[key] = {
        key: key,
        date: date,
        month: Number(Utilities.formatDate(date, 'Asia/Seoul', 'M')),
        subject: subject,
        text: Utilities.formatDate(date, 'Asia/Seoul', 'yyMMdd') + ' ' + parsed.requester + ' · ' + parsed.title
      };
    });
  });
  return Object.keys(byKey).map(k => byKey[k]).sort((a, b) => a.date - b.date);
}

/**
 * "(참조) 센시님의 'AI(Claude/ChatGPT) 사용신청서 ' 승인이 진행 중이에요."
 * "센시님이 'AI(...) 사용신청서' 승인을 요청했어요." 등에서 신청자/문서 제목 추출.
 */
function parseFlexSubject_(subject) {
  const m = subject.match(/^\s*(?:\(참조\)\s*)?(.+?)님[이의]\s*(?:요청한\s*)?[‘'"“]([^’'"”]+)[’'"”]/);
  if (!m) return null;
  return { requester: m[1].trim(), title: m[2].trim() };
}


// ============================================================================
// 3부. 월별 자금 집행 + 세금계산서
// ============================================================================

/**
 * 월별 자금 집행 → 업무 보드 "N월 자금 집행 건" 카드 자동 관리.
 * (설치는 이 파일 맨 위 참고)
 *
 * 규칙 (재무팀이 Slack #announcement에 매달 실제 집행일을 공지 - 여기 계산값은 기본값이고,
 * 공지와 다르면 사람이 보드에서 하위 항목 앞 날짜를 고친다. 스크립트는 고친 값을 존중한다.)
 *   - 집행일: 10일, 25일, 말일. 주말/공휴일이면 직전 영업일로 당긴다.
 *   - 회사 연말 휴무(매년 12/25 ~ 1/1)도 휴일로 본다 → 12월은 25일자·말일자 모두 24일(평일이면)로.
 *   - 지출품의서 작성일 = 집행일의 2영업일 전 (주말·공휴일·연말 휴무 제외).
 *
 * 동작 (fundDaily, 1시간마다)
 *   1. 이번 달 카드가 없으면(완료된 것 포함) 고정 칸 맨 위에 만든다.
 *      비고 = 집행일/작성일 표, 하위 항목 = 고정 집행 건 ("YYMMDD(집행일) 법인 거래처 내용").
 *   2. 세금계산서 메일 중 INVOICE_VENDORS(직접 처리하는 거래처)에서 온 것만, 메일 받은 날 기준으로
 *      품의 작성일이 아직 안 지난 가장 가까운 집행일에 하위 항목으로 추가한다.
 *      (다음 달로 넘어가면 다음 달 카드를 미리 만든다.) 목록에 없는 거래처·고정 건 거래처는 무시.
 *   3. 완료 안 된 자금 집행 카드마다, 체크 안 된 하위 항목 중 가장 이른 집행일(앞 6자리)의 작성일을
 *      카드 날짜로 맞춘다 → 캘린더에 뜨고, 지나면 "지연". 다 체크되면 날짜를 비운다.
 *      (그래서 이 카드들의 날짜는 스크립트가 관리한다 - 손으로 바꿔도 다음 실행 때 다시 계산됨)
 */

const FUND = {
  cardTitle: month => month + '월 자금 집행 건',
  cardTitleRe: /^(\d{1,2})월 자금 집행 건$/,
  categoryId: 'cat-admin', // 사내행정 (지난달 카드가 있으면 그 카테고리를 따라감)
  execDays: [10, 25, 31], // 31 = 말일
  writeLeadBizDays: 2,
  // 고정 집행 건 (전월분 정산). text 앞에 "YYMMDD " (집행일)이 붙는다.
  fixed: [
    { day: 10, text: '111퍼센트 메가존소프트 GWS 이용대금 정산' },
    { day: 10, text: '111퍼센트 레인업 HW/SW 구매 비용 정산' },
    { day: 10, text: '리치에일리언 메가존소프트 GWS 이용대금 정산' },
    { day: 25, text: '리치에일리언 메가존소프트 GCP 이용대금 정산' },
    { day: 31, text: '리치에일리언 메가존클라우드 AWS 이용대금 정산' }
  ],
  holidayCalendarId: 'ko.south_korea#holiday@group.v.calendar.google.com',

  // ---- 세금계산서 ----
  // 직접 지출품의서를 쓰는 거래처. fundDryRun 로그의 "[목록에 없음]" 거래처 중 직접 처리하는 곳이
  // 있으면 여기에 추가. 고정 건과 같은 "법인 + 거래처" 조합(예: 111퍼센트 + 레인업)은 아래에서 자동 제외되니
  // 고정 건 거래처라도 다른 법인 건을 처리하면 넣어도 된다 (예: 슈퍼리스트 + 레인업).
  //   match: 보낸 사람/제목/본문에서 거래처를 찾는 정규식, name: 보드에 적을 이름,
  //   item: 메일에 품목이 없을 때 쓸 기본 내용 (이카운트 메일은 품목이 안 나옴)
  INVOICE_VENDORS: [
    { match: /맥플러스/, name: '맥플러스', item: 'SW 구매' },
    { match: /지란지교소프트/, name: '지란지교소프트', item: '오피스키퍼' },
    { match: /타라티피에스/, name: '타라티피에스', item: '명함 제작' },
    { match: /레인업/, name: '레인업', item: 'HW 구매' }
  ],
  // 심바가 품의하는 법인 (= 공급받는 자). 앞에서부터 먼저 찾은 것
  // (111퍼센트는 품목명이나 "슈퍼패스트 주식회사_111%" 같은 표기에도 섞여 나와서 맨 뒤)
  CORPS: [
    { match: /리치\s*에일리언/, name: '리치에일리언' },
    { match: /하이페라/, name: '하이페라' },
    { match: /슈퍼패스트/, name: '슈퍼패스트' },
    { match: /슈퍼리스트/, name: '슈퍼리스트' },
    { match: /111\s*퍼센트/, name: '111퍼센트' }
  ],
  // 그룹 내 다른 법인 - 이쪽 앞으로 온 세금계산서는 등록하지 않는다 (제목/본문에 먼저 나오면 제외)
  OTHER_CORPS: [/포스트레전드/, /프롬마스/],
  // 세금계산서가 아닌 메일 / 중복 알림 제외
  SKIP_RULES: [
    { test: m => /hometax\.go\.kr/i.test(m.from), why: '국세청 알림 (거래처 메일과 중복)' },
    { test: m => /^\s*(re|fw|fwd)\s*:/i.test(m.subject), why: '회신/전달 메일' },
    { test: m => /@111percent\.net/i.test(m.from) && !/ via /i.test(m.from), why: '내부 직원 메일' }
  ],
  invoiceQuery: '(세금계산서 OR 계산서) -in:sent',
  invoiceSeenProp: 'FUND_INVOICE_SEEN',
  invoiceSeenLimit: 2000
};

/** 트리거가 호출하는 본 함수 */
function fundDaily() {
  const today = todayKst_();
  const holidays = koreanHolidays_(today.y - 1, today.y + 1);
  const props = PropertiesService.getScriptProperties();
  const seen = JSON.parse(props.getProperty(FUND.invoiceSeenProp) || '[]');
  const seenSet = new Set(seen);
  const invoices = collectInvoices_('newer_than:3d').filter(inv => inv.vendor && !inv.skip && !seenSet.has(inv.key));
  const seatMonths = JSON.parse(props.getProperty(SEAT.createdProp) || '[]');
  let seatMade = '';

  mutateBoard_(list => {
    const changed = fundMutate_(list, today, holidays, invoices);
    const mark = t => { t.updatedAt = Date.now(); if (changed.indexOf(t) === -1) changed.push(t); };
    seatMade = seatMutate_(list, today, holidays, seatMonths, mark); // 4부
    return changed;
  });

  if (seatMade) {
    seatMonths.push(seatMade);
    props.setProperty(SEAT.createdProp, JSON.stringify(seatMonths.slice(-SEAT.createdLimit)));
  }
  if (invoices.length) {
    invoices.forEach(inv => seen.push(inv.key));
    props.setProperty(FUND.invoiceSeenProp, JSON.stringify(seen.slice(-FUND.invoiceSeenLimit)));
    Logger.log('세금계산서 ' + invoices.length + '건 반영');
  }
}

/** 보드에 쓰지 않고: 이번 달/다음 달 일정, 최근 30일 세금계산서 분류, 지금 적용될 보드 변경을 로그로 확인 */
function fundDryRun() {
  const today = todayKst_();
  const holidays = koreanHolidays_(today.y - 1, today.y + 1);
  Logger.log('공휴일 캘린더에서 읽은 휴일 ' + holidays.size + '개: ' + Array.from(holidays).sort().join(', '));
  [0, 1].forEach(offset => {
    const ym = addMonths_(today.y, today.m, offset);
    Logger.log('==== ' + FUND.cardTitle(ym.m) + ' (' + ym.y + ') ====');
    Logger.log(scheduleNotes_(monthSchedule_(ym.y, ym.m, holidays)));
    fixedSubtaskTexts_(ym.y, ym.m, holidays).forEach(t => Logger.log('  □ ' + t));
  });

  Logger.log('==== 최근 30일 세금계산서 메일 ====');
  const seenSet = new Set(JSON.parse(PropertiesService.getScriptProperties().getProperty(FUND.invoiceSeenProp) || '[]'));
  const all = collectInvoices_('newer_than:30d');
  all.forEach(inv => {
    const when = Utilities.formatDate(inv.date, 'Asia/Seoul', 'MM/dd');
    if (inv.skip) { Logger.log('[제외: ' + inv.skip + ']  ' + when + '  ' + inv.subject); return; }
    if (!inv.vendor) { Logger.log('[목록에 없음] ' + (inv.guess || '?') + '  ' + when + '  ' + inv.subject); return; }
    Logger.log((seenSet.has(inv.key) ? '[이미 등록]' : '[등록 대상]') + '  ' + when + '  ' +
      invoiceSubtaskText_(inv, pickExec_(inv.date, holidays).exec) + '\n        ← ' + inv.from + ' | ' + inv.subject);
  });

  const fresh = all.filter(inv => inv.vendor && !inv.skip && !seenSet.has(inv.key) &&
    (Date.now() - inv.date.getTime()) < 3 * 86400000); // fundDaily와 같은 3일 창
  const list = readBoardTasks_();
  const changed = fundMutate_(list, today, holidays, fresh);
  seatPreview_(list, today, holidays, changed);
  if (!changed.length) Logger.log('보드 변경 없음');
  changed.forEach(t => Logger.log('[적용 예정] ' + t.title + ' → 날짜 ' + (t.date || '(없음)') + ', 하위 ' + t.subtasks.length + '개'));
}

/** list를 고치고 바뀐 카드 배열을 돌려준다 (mutateBoard_ 재시도 때 다시 불려도 안전). */
function fundMutate_(list, today, holidays, invoices) {
  const changed = [];
  const mark = t => { t.updatedAt = Date.now(); if (changed.indexOf(t) === -1) changed.push(t); };

  // 1. 이번 달 카드
  ensureFundCard_(list, today.y, today.m, holidays, mark);

  // 2. 세금계산서 → 가까운 집행일
  (invoices || []).forEach(inv => {
    const pick = pickExec_(inv.date, holidays);
    const card = ensureFundCard_(list, pick.y, pick.m, holidays, mark);
    if (!Array.isArray(card.subtasks)) card.subtasks = [];
    // 메일 하나 = 하위 항목 하나. mailId는 보드 앱이 건드리지 않는 추가 필드라 체크/수정/이동해도 남는다.
    if (card.subtasks.some(s => s.mailId === inv.key)) return;
    // 같은 날 같은 거래처 세금계산서가 여러 장이면 문구가 같아지니 (2), (3)을 붙여 구분
    const base = invoiceSubtaskText_(inv, pick.exec);
    let text = base;
    for (let k = 2; card.subtasks.some(s => s.text === text); k++) text = base + ' (' + k + ')';
    const sub = newSubtask_(text);
    sub.mailId = inv.key;
    // 같은 집행일 항목들 바로 뒤에 끼운다 (집행일 순서 유지)
    const at = card.subtasks.findIndex(s => { const d = parseYymmdd_(s.text); return d && d > pick.exec; });
    card.subtasks.splice(at === -1 ? card.subtasks.length : at, 0, sub);
    mark(card);
  });

  // 3. 카드 날짜 = 다음 작성일
  syncCardDates_(list, FUND.cardTitleRe, d => bizDaysBefore_(d, FUND.writeLeadBizDays, holidays), mark);
  return changed;
}

/** y년 m월 카드를 찾고(완료 포함), 없으면 고정 건을 채워 새로 만든다. */
function ensureFundCard_(list, y, m, holidays, mark) {
  const title = FUND.cardTitle(m);
  const existing = findMonthCard_(list, title);
  if (existing) return existing;
  const prev = list
    .filter(t => t.assignee === BOARD.assignee && FUND.cardTitleRe.test(String(t.title || '').trim()))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  const task = newPinnedTask_(list, title, prev ? prev.category : FUND.categoryId, scheduleNotes_(monthSchedule_(y, m, holidays)));
  task.subtasks = fixedSubtaskTexts_(y, m, holidays).map(newSubtask_);
  mark(task);
  return task;
}

// ---------- 세금계산서 메일 ----------

/**
 * 세금계산서 메일을 모아서 [{key, date, from, subject, vendor, corp, item, skip, guess}]로 돌려준다.
 *   skip: 제외 사유 (국세청 알림, 회신/전달, 내부 메일, 다른 법인, 법인 확인 안 됨) - 있으면 등록 안 함
 *   vendor: INVOICE_VENDORS 이름, 없으면 null (guess = 추정 거래처명, 로그용)
 */
function collectInvoices_(window) {
  const threads = GmailApp.search(FUND.invoiceQuery + ' ' + window, 0, 200);
  const out = [];
  threads.forEach(thread => thread.getMessages().forEach(msg => {
    const subject = msg.getSubject() || '';
    const from = msg.getFrom() || '';
    const body = msg.getPlainBody() || '';
    if (!/계산서/.test(subject + ' ' + body.slice(0, 2000))) return;
    const inv = { key: msg.getId(), date: msg.getDate(), from: from, subject: subject,
      vendor: null, corp: '', item: '', skip: '', guess: '' };
    out.push(inv);

    const rule = FUND.SKIP_RULES.find(r => r.test(inv));
    if (rule) { inv.skip = rule.why; return; }

    const head = from + '\n' + subject + '\n' + body.slice(0, 3000);
    const v = FUND.INVOICE_VENDORS.find(x => x.match.test(head)) || null;
    if (!v) { inv.guess = guessVendor_(from, subject, body); return; }
    inv.vendor = v.name;
    inv.item = extractItem_(body) || v.item;

    // 공급받는 법인: 제목에서 먼저, 없으면 본문 앞부분에서
    const corpOf = text => {
      const mine = FUND.CORPS.find(c => c.match.test(text));
      const other = FUND.OTHER_CORPS.find(re => re.test(text));
      if (other && (!mine || text.search(other) < text.search(mine.match))) return { other: text.match(other)[0] };
      return mine ? { mine: mine.name } : null;
    };
    const found = corpOf(subject) || corpOf(body.slice(0, 3000));
    if (!found) inv.skip = '법인 확인 안 됨';
    else if (found.other) inv.skip = '다른 법인: ' + found.other;
    else if (FUND.fixed.some(f => f.text.indexOf(found.mine + ' ' + v.name + ' ') === 0))
      inv.skip = '고정 건 (' + found.mine + ' ' + v.name + ')';
    else inv.corp = found.mine;
  }));
  return out.sort((a, b) => a.date - b.date);
}

/** 본문에서 "품목" / "품목명" 다음 값 (WEHAGO, 스마일EDI 형식). 없으면 ''. */
function extractItem_(body) {
  const m = body.match(/품목(?:명)?\s*[:：|]?\s*\n?\s*([^\n|]+)/);
  if (!m) return '';
  const v = m[1].trim();
  if (!v || /^(공급가액|부가세액|수량|단가|작성일|금액)/.test(v)) return '';
  return v.length > 60 ? v.slice(0, 60) + '…' : v;
}

/** 목록에 없는 거래처 로그용 추정 이름 */
function guessVendor_(from, subject, body) {
  let m = subject.match(/^\s*(.+?)에서\s.+?\(으\)로/); // 스마일EDI 등
  if (m) return m[1];
  m = body.match(/\[([^\]]+)\]\s*로부터/); // 이카운트
  if (m) return m[1];
  m = from.match(/^"?([^"<]+?)"?\s*</); // WEHAGO 등은 보낸 사람 이름이 거래처
  return m ? m[1].replace(/\[발신전용\]/, '').trim() : from;
}

function invoiceSubtaskText_(inv, exec) {
  return yymmdd_(exec) + ' ' + [inv.corp, inv.vendor, inv.item].filter(Boolean).join(' ') +
    ' 비용 정산 (세금계산서 ' + Utilities.formatDate(inv.date, 'Asia/Seoul', 'MM/dd') + ')';
}

/** 메일 받은 날 기준, 품의 작성일이 아직 안 지난(당일 포함) 가장 가까운 집행일 */
function pickExec_(date, holidays) {
  const dayIso = Utilities.formatDate(date, 'Asia/Seoul', 'yyyy-MM-dd');
  const p = dayIso.split('-').map(Number);
  for (let offset = 0; offset < 3; offset++) {
    const ym = addMonths_(p[0], p[1], offset);
    const hit = monthSchedule_(ym.y, ym.m, holidays).find(s => iso_(s.write) >= dayIso);
    if (hit) return { y: ym.y, m: ym.m, exec: hit.exec };
  }
  throw new Error('집행일 계산 실패: ' + dayIso);
}

// ---------- 날짜 계산 (모두 UTC 자정 Date로 다뤄서 시간대 영향 없음) ----------

function monthSchedule_(y, m, holidays) {
  const byIso = {};
  FUND.execDays.forEach(day => {
    const exec = execDate_(y, m, day, holidays);
    const key = iso_(exec);
    if (!byIso[key]) byIso[key] = { exec: exec, write: bizDaysBefore_(exec, FUND.writeLeadBizDays, holidays), days: [] };
    byIso[key].days.push(day);
  });
  return Object.keys(byIso).sort().map(k => byIso[k]);
}

function execDate_(y, m, day, holidays) {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  let d = new Date(Date.UTC(y, m - 1, Math.min(day, last)));
  while (!isBizDay_(d, holidays)) d = addDays_(d, -1);
  return d;
}

function bizDaysBefore_(d, n, holidays) {
  let cur = d;
  let count = 0;
  while (count < n) {
    cur = addDays_(cur, -1);
    if (isBizDay_(cur, holidays)) count++;
  }
  return cur;
}

function isBizDay_(d, holidays) {
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  if (holidays.has(iso_(d))) return false;
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  if ((m === 12 && day >= 25) || (m === 1 && day === 1)) return false; // 회사 연말 휴무
  return true;
}

function fixedSubtaskTexts_(y, m, holidays) {
  return FUND.fixed.map(f => yymmdd_(execDate_(y, m, f.day, holidays)) + ' ' + f.text);
}

function scheduleNotes_(schedule) {
  const dayLabel = d => (d === 31 ? '말일' : d + '일');
  return schedule.map(s => fmtMd_(s.exec) + ' 집행 ← ' + fmtMd_(s.write) + ' 품의 작성' +
    (s.days.length > 1 ? ' (' + s.days.map(dayLabel).join('·') + '자)' : '')).join('\n') +
    '\n※ 규칙 계산값 - #announcement 공지와 다르면 하위 항목 앞 날짜를 고쳐주세요';
}

function koreanHolidays_(fromYear, toYear) {
  const set = new Set();
  let cal = CalendarApp.getCalendarById(FUND.holidayCalendarId);
  if (!cal) {
    try { cal = CalendarApp.subscribeToCalendar(FUND.holidayCalendarId, { hidden: true }); } catch (e) { cal = null; }
  }
  if (!cal) {
    Logger.log('⚠ 대한민국 공휴일 캘린더를 못 읽었습니다 - 주말/연말 휴무만 반영합니다');
    return set;
  }
  cal.getEvents(new Date(fromYear, 0, 1), new Date(toYear + 1, 0, 1)).forEach(ev => {
    // 구글 공휴일 캘린더에는 쉬지 않는 기념일도 섞여 있다 (설명에 "기념일"/"Observance")
    if (/기념일|observance/i.test(ev.getDescription() || '')) return;
    let d = ev.getAllDayStartDate();
    const end = ev.getAllDayEndDate(); // 마지막 날 다음 날 (exclusive)
    while (d < end) {
      set.add(Utilities.formatDate(d, 'Asia/Seoul', 'yyyy-MM-dd'));
      d = new Date(d.getTime() + 86400000);
    }
  });
  return set;
}

function todayKst_() {
  const s = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd').split('-').map(Number);
  return { y: s[0], m: s[1], d: s[2] };
}

function addMonths_(y, m, n) {
  const idx = (y * 12 + (m - 1)) + n;
  return { y: Math.floor(idx / 12), m: (idx % 12) + 1 };
}

function addDays_(d, n) { return new Date(d.getTime() + n * 86400000); }
function iso_(d) { return d.toISOString().slice(0, 10); }
function yymmdd_(d) { return iso_(d).slice(2).replace(/-/g, ''); }
function fmtMd_(d) {
  return String(d.getUTCMonth() + 1).padStart(2, '0') + '/' + String(d.getUTCDate()).padStart(2, '0') +
    '(' + '일월화수목금토'.charAt(d.getUTCDay()) + ')';
}

// ============================================================================
// 4부. AI 시트 확정 (Claude Team / ChatGPT Business)
// ============================================================================

/**
 * 양쪽 플랜을 오가는 변경이 많아서, 청구일 2영업일 전까지 남은 시트를 실제 인원에 맞게 확정한다.
 *   - 매달 1일(fundDaily가 1시간마다 돌다가) 고정 칸 맨 위에 "N월 AI 시트 확정" 카드를 만든다.
 *     하위 항목 = "YYMMDD(확정 기한) 플랜 시트 확정 (MM/dd 청구)", 기한 이른 순.
 *   - 확정 기한 = 청구일의 2영업일 전 (주말·공휴일·연말 휴무 제외). 청구일은 카드 결제라 당기지 않는다.
 *   - 카드 날짜 = 체크 안 된 항목 중 가장 이른 기한 → 캘린더에 뜨고, 지나면 "지연". 다 체크하면 비워짐.
 *   - 한 번 만든 달은 스크립트 속성 AI_SEAT_MONTHS에 적어 두어서, 카드를 지워도 다시 만들지 않는다.
 *   - 그 달 기한이 이미 다 지났으면 만들지 않는다 (월 중간에 설치해도 지난 기한 카드가 생기지 않게).
 */
const SEAT = {
  cardTitle: month => month + '월 AI 시트 확정',
  cardTitleRe: /^(\d{1,2})월 AI 시트 확정$/,
  categoryId: 'cat-buy', // 구매·발주 (지난달 카드가 있으면 그 카테고리를 따라감)
  leadBizDays: 2,
  plans: [
    { day: 8, name: 'ChatGPT Business' },
    { day: 13, name: 'Claude Team' }
  ],
  createdProp: 'AI_SEAT_MONTHS',
  createdLimit: 36
};

/** y년 m월 플랜별 {name, bill(청구일), due(확정 기한)}, 기한 이른 순 */
function seatSchedule_(y, m, holidays) {
  return SEAT.plans.map(p => {
    const bill = new Date(Date.UTC(y, m - 1, p.day));
    return { name: p.name, bill: bill, due: bizDaysBefore_(bill, SEAT.leadBizDays, holidays) };
  }).sort((a, b) => a.due - b.due);
}

function seatSubtaskText_(s) {
  return yymmdd_(s.due) + ' ' + s.name + ' 시트 확정 (' + fmtMd_(s.bill) + ' 청구)';
}

function seatNotes_(sched) {
  return sched.map(s => s.name + ': ' + fmtMd_(s.bill) + ' 청구 ← ' + fmtMd_(s.due) + '까지 확정').join('\n') +
    '\n남은 시트를 실제 사용 인원에 맞게 정리 (플랜 변경·퇴사·신규 반영)';
}

/**
 * 이번 달 카드가 필요하면 만들고, 완료 안 된 AI 시트 카드들의 날짜를 맞춘다.
 * createdMonths: 이미 만든 달 ['2027-01', ...]. 반환: 이번 실행에서 기록할 달 키 (없으면 '').
 */
function seatMutate_(list, today, holidays, createdMonths, mark) {
  const key = today.y + '-' + String(today.m).padStart(2, '0');
  let made = '';
  if (createdMonths.indexOf(key) === -1) {
    const title = SEAT.cardTitle(today.m);
    if (findMonthCard_(list, title)) {
      made = key; // 손으로 이미 만든 카드가 있음 → 기록만
    } else {
      const sched = seatSchedule_(today.y, today.m, holidays);
      const todayIso = today.y + '-' + String(today.m).padStart(2, '0') + '-' + String(today.d).padStart(2, '0');
      if (sched.some(s => iso_(s.due) >= todayIso)) {
        const prev = list
          .filter(t => t.assignee === BOARD.assignee && SEAT.cardTitleRe.test(String(t.title || '').trim()))
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
        const task = newPinnedTask_(list, title, prev ? prev.category : SEAT.categoryId, seatNotes_(sched));
        task.subtasks = sched.map(s => newSubtask_(seatSubtaskText_(s)));
        mark(task);
        made = key;
      }
    }
  }
  syncCardDates_(list, SEAT.cardTitleRe, d => d, mark);
  return made;
}

/** fundDryRun에서 부른다: 이번 달/다음 달 AI 시트 일정과 지금 실행하면 생길 변경을 로그로 (보드에는 안 씀) */
function seatPreview_(list, today, holidays, changed) {
  [0, 1].forEach(offset => {
    const ym = addMonths_(today.y, today.m, offset);
    Logger.log('==== ' + SEAT.cardTitle(ym.m) + ' (' + ym.y + ') ====');
    seatSchedule_(ym.y, ym.m, holidays).forEach(s => Logger.log('  □ ' + seatSubtaskText_(s)));
  });
  const months = JSON.parse(PropertiesService.getScriptProperties().getProperty(SEAT.createdProp) || '[]');
  const mark = t => { if (changed.indexOf(t) === -1) changed.push(t); };
  const made = seatMutate_(list, today, holidays, months, mark);
  if (!made && months.indexOf(today.y + '-' + String(today.m).padStart(2, '0')) === -1) {
    Logger.log('이번 달 AI 시트 확정 기한이 이미 지나서 이번 달 카드는 만들지 않음 → 다음 달 1일에 생성');
  }
}

/** "270125 리치에일리언 ..." → 2027-01-25 (UTC Date). 형식이 아니면 null. */
function parseYymmdd_(text) {
  const m = String(text || '').match(/^(\d{2})(\d{2})(\d{2})\s/);
  if (!m) return null;
  const d = new Date(Date.UTC(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCMonth() === Number(m[2]) - 1 ? d : null; // 251340 같은 잘못된 날짜 거르기
}
