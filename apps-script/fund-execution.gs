/**
 * 월별 자금 집행 → 업무 보드 "N월 자금 집행 건" 카드 자동 관리.
 * (설치는 board-common.gs 맨 위 참고)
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
  // 직접 지출품의서를 쓰는 비고정 거래처만. 고정 건 거래처(메가존소프트·메가존클라우드·레인업)는
  // 일부러 넣지 않는다 - 넣으면 매달 고정 항목과 중복된다. fundDryRun 로그의 "[목록에 없음]" 거래처 중
  // 직접 처리하는 곳이 있으면 여기에 추가.
  //   match: 보낸 사람/제목/본문에서 거래처를 찾는 정규식, name: 보드에 적을 이름,
  //   item: 메일에 품목이 없을 때 쓸 기본 내용 (이카운트 메일은 품목이 안 나옴)
  INVOICE_VENDORS: [
    { match: /맥플러스/, name: '맥플러스', item: 'SW 구매' },
    { match: /지란지교소프트/, name: '지란지교소프트', item: '오피스키퍼' },
    { match: /타라티피에스/, name: '타라티피에스', item: '명함 제작' },
    { match: /슈퍼리스트/, name: '슈퍼리스트', item: 'HW 구매' }
  ],
  // 공급받는 법인. 앞에서부터 먼저 찾은 것 (111퍼센트는 품목명에도 자주 들어가서 맨 뒤)
  CORPS: [
    { match: /리치\s*에일리언/, name: '리치에일리언' },
    { match: /하이페라/, name: '하이페라' },
    { match: /111\s*퍼센트/, name: '111퍼센트' }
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
  const invoices = collectInvoices_('newer_than:3d').filter(inv => inv.vendor && !seenSet.has(inv.key));

  mutateBoard_(list => fundMutate_(list, today, holidays, invoices));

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
    const tag = !inv.vendor ? '[목록에 없음] ' + (inv.guess || '?')
      : seenSet.has(inv.key) ? '[이미 등록]' : '[등록 대상]';
    Logger.log(tag + '  ' + Utilities.formatDate(inv.date, 'Asia/Seoul', 'MM/dd') + '  ' +
      (inv.vendor ? invoiceSubtaskText_(inv, pickExec_(inv.date, holidays).exec) : inv.subject));
  });

  const fresh = all.filter(inv => inv.vendor && !seenSet.has(inv.key) &&
    (Date.now() - inv.date.getTime()) < 3 * 86400000); // fundDaily와 같은 3일 창
  const changed = fundMutate_(readBoardTasks_(), today, holidays, fresh);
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
    const text = invoiceSubtaskText_(inv, pick.exec);
    if (card.subtasks.some(s => s.text === text)) return;
    // 같은 집행일 항목들 바로 뒤에 끼운다 (집행일 순서 유지)
    const at = card.subtasks.findIndex(s => { const d = parseYymmdd_(s.text); return d && d > pick.exec; });
    card.subtasks.splice(at === -1 ? card.subtasks.length : at, 0, newSubtask_(text));
    mark(card);
  });

  // 3. 카드 날짜 = 다음 작성일
  list.forEach(t => {
    if (t.assignee !== BOARD.assignee || t.status === 'done' || !FUND.cardTitleRe.test(String(t.title || '').trim())) return;
    const pendingExec = (Array.isArray(t.subtasks) ? t.subtasks : [])
      .filter(s => !s.done)
      .map(s => parseYymmdd_(s.text))
      .filter(Boolean)
      .sort((a, b) => a - b)[0];
    const want = pendingExec ? iso_(bizDaysBefore_(pendingExec, FUND.writeLeadBizDays, holidays)) : '';
    if ((t.date || '') !== want) {
      t.date = want;
      mark(t);
    }
  });
  return changed;
}

/** y년 m월 카드를 찾고(완료 포함), 없으면 고정 건을 채워 새로 만든다. */
function ensureFundCard_(list, y, m, holidays, mark) {
  const title = FUND.cardTitle(m);
  const existing = findMyTask_(list, title, true);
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
 * 세금계산서 메일을 모아서 [{key, date, vendor, corp, item, subject, guess}]로 돌려준다.
 * vendor가 null이면 INVOICE_VENDORS에 없는 거래처 (guess = 추정 거래처명, 로그용).
 */
function collectInvoices_(window) {
  const threads = GmailApp.search(FUND.invoiceQuery + ' ' + window, 0, 100);
  const out = [];
  threads.forEach(thread => thread.getMessages().forEach(msg => {
    const subject = msg.getSubject() || '';
    const from = msg.getFrom() || '';
    const body = msg.getPlainBody() || '';
    if (!/계산서/.test(subject + ' ' + body.slice(0, 2000))) return;
    const head = from + '\n' + subject + '\n' + body.slice(0, 3000);
    const v = FUND.INVOICE_VENDORS.find(x => x.match.test(head)) || null;
    const corp = FUND.CORPS.find(c => c.match.test(subject + '\n' + body.slice(0, 3000)));
    out.push({
      key: msg.getId(),
      date: msg.getDate(),
      subject: subject,
      vendor: v ? v.name : null,
      corp: corp ? corp.name : '',
      item: v ? (extractItem_(body) || v.item) : '',
      guess: v ? '' : guessVendor_(from, subject, body)
    });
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

/** "270125 리치에일리언 ..." → 2027-01-25 (UTC Date). 형식이 아니면 null. */
function parseYymmdd_(text) {
  const m = String(text || '').match(/^(\d{2})(\d{2})(\d{2})\s/);
  if (!m) return null;
  const d = new Date(Date.UTC(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCMonth() === Number(m[2]) - 1 ? d : null; // 251340 같은 잘못된 날짜 거르기
}
