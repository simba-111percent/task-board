/**
 * FLEX 결재 알림 메일 → 업무 보드 "N월 FLEX 결재" 카드의 하위 항목으로 자동 등록.
 * (설치는 board-common.gs 맨 위 참고)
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
