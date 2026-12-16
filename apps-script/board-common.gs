/**
 * 업무 보드 자동화 공통 부분 (같은 Apps Script 프로젝트의 flex-to-board.gs, fund-execution.gs가 같이 씀).
 *
 * 설치 (회사 Google 계정 - FLEX/세금계산서 메일을 받는 계정)
 *   1. script.google.com > 새 프로젝트 > 이 폴더의 .gs 파일 3개를 같은 이름으로 만들어 붙여넣기
 *   2. 프로젝트 설정 > 시간대 "(GMT+09:00) 서울"
 *   3. 프로젝트 설정 > 스크립트 속성에 BOARD_CODE 추가
 *      값 = 업무 보드 하단 "동기화" > "코드만 복사"로 복사한 코드.
 *      (코드는 보드 전체 읽기/쓰기 권한이라 이 파일이나 저장소에 절대 적지 말 것)
 *   4. 미리보기: flexDryRun, fundDryRun 실행 → 실행 로그 확인 (보드에는 아무것도 안 씀)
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
  if (!code) throw new Error('스크립트 속성 BOARD_CODE가 없습니다 (board-common.gs 설치 3번 참고)');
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
