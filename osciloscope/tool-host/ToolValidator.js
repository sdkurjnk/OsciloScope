'use strict';

/**
 * ToolValidator
 * - 블랙박스 유효성 검사 (설계문서 7장, 플러그인 구조 전환 후 11항목)
 *
 * 도구의 소스는 읽지 않는다. 정해진 입력을 넣고 **거동만** 본다.
 * 실제 실행과 **같은 ToolSession**으로 mount → activate → update → deactivate를 돌린다 —
 * 검사와 실행이 다른 경로를 타면 "검사는 통과했는데 실행하면 깨진다"가 생긴다.
 *
 * 이 모듈은 ValidationPanel이 띄운 전용 임시 패널에서 실행된다. 도구가 무한 루프에
 * 빠지면 확장이 그 패널을 dispose해서 회수하므로, 여기서는 시간을 재기만 하면 된다.
 *
 * | # | 항목         | 보는 것 |
 * |---|--------------|---------|
 * | 1 | 로드         | import 성공, default export가 객체 |
 * | 2 | 형태         | metadata 4필드, activate·deactivate 함수, metadata.id = 도구 id |
 * | 3 | 최상위 부작용 | import만으로 DOM·전역이 바뀌지 않음 |
 * | 4 | activate 실행 | 픽스처 5종에서 예외 없음 |
 * | 5 | 동기성       | activate · deactivate · onLogUpdate 콜백이 Promise를 반환하지 않음 |
 * | 6 | 입력 불변     | activate·갱신 후 getLogs() 결과가 그대로 |
 * | 7 | 결정성       | activate → deactivate → activate를 새 컨테이너에 반복해 같은 DOM |
 * | 8 | 로그 갱신     | 다른 픽스처로 onLogUpdate 발생 → 예외 없음 (구독 안 하면 skip) |
 * | 9 | 영역 격리     | 컨테이너 밖(document · shadow root) 변경 없음, 전역 추가 없음 |
 * |10 | 정리         | deactivate 후 타이머·전역 리스너가 남지 않음 |
 * |11 | 실행 시간     | 픽스처당 3초, 전체 13초 |
 */

import { importTool } from './ToolLoader.js';
import { ToolSession, ToolContractError, shapeError } from './ToolHost.js';
import { messageOf } from '../js/util.js';

import normal    from './fixtures/normal.js';
import empty     from './fixtures/empty.js';
import deleted   from './fixtures/deleted.js';
import recursive from './fixtures/recursive.js';
import legacy    from './fixtures/legacy.js';

/** 주입 순서 고정 (설계문서 7.2) */
const FIXTURES = [
  ['normal',    normal],
  ['empty',     empty],
  ['deleted',   deleted],
  ['recursive', recursive],
  ['legacy',    legacy]
];

const FIXTURE_BUDGET_MS = 3_000;
/** 전체 예산. 확장의 15초 타임아웃보다 먼저 끝나야 리포트를 돌려줄 수 있다. */
const TOTAL_BUDGET_MS   = 13_000;

const FILE_PATH = '/validation/fixture.jsonl';

/** 선언 순서 = 리포트 행 순서 */
const CHECK = {
  LOAD        : '로드',
  SHAPE       : '형태',
  SIDE_EFFECT : '최상위 부작용',
  ACTIVATE    : 'activate 실행',
  SYNC        : '동기성',
  IMMUTABLE   : '입력 불변',
  DETERMINISM : '결정성',
  LOG_UPDATE  : '로그 갱신',
  ISOLATION   : '영역 격리',
  CLEANUP     : '정리',
  DURATION    : '실행 시간'
};

/**
 * @param {{toolId: string, toolUri: string}} payload
 * @returns {Promise<ValidationReport>}
 */
export async function runValidation({ toolId, toolUri }) {
  const report = new Report(toolId);
  const started = now();

  // --- 1. 로드 · 3. 최상위 부작용 ---
  // 모듈 최상위 코드는 import 시점에 실행된다. 여기서 DOM을 건드리거나 전역을 늘리면
  // 도구를 고르는 것만으로 부작용이 난다.
  const globalsBefore = globalKeys();
  const domWatch = watchMutations(document, null);

  let tool;
  try {
    // 검사 때마다 새로 로드해야 앞선 검사가 남긴 모듈 상태에 영향받지 않는다.
    tool = await importTool(toolUri, `check${started}`);
  } catch (err) {
    domWatch.stop();
    report.fail(CHECK.LOAD, `import에 실패했습니다: ${messageOf(err)}`);
    return report.build();
  }

  const outsideDom = domWatch.stop();
  const newGlobals = diffKeys(globalsBefore, globalKeys());

  if (!tool || typeof tool !== 'object') {
    report.fail(CHECK.LOAD, 'default export가 객체가 아닙니다.');
    return report.build();
  }
  report.pass(CHECK.LOAD, 'import에 성공했고 default export가 객체입니다.');

  if (outsideDom.length > 0) {
    report.fail(CHECK.SIDE_EFFECT, `import만으로 DOM이 변경되었습니다: ${outsideDom[0]}`);
  } else if (newGlobals.length > 0) {
    report.fail(CHECK.SIDE_EFFECT, `import만으로 전역이 추가되었습니다: ${newGlobals.join(', ')}`);
  } else {
    report.pass(CHECK.SIDE_EFFECT, '모듈 최상위에서 부작용이 없습니다.');
  }

  // --- 2. 형태 ---
  const problem = shapeError(tool, toolId);
  if (problem) {
    report.fail(CHECK.SHAPE, problem);
    return report.build();   // activate를 돌릴 수 없다
  }
  report.pass(CHECK.SHAPE, 'metadata와 activate/deactivate가 계약대로 있습니다.');

  // --- 픽스처별 검사 ---
  for (let i = 0; i < FIXTURES.length; i++) {
    const [name, logs] = FIXTURES[i];
    if (now() - started > TOTAL_BUDGET_MS) {
      report.fail(CHECK.DURATION, `전체 검사가 ${TOTAL_BUDGET_MS / 1000}초를 넘겨 ${name} 이후를 건너뛰었습니다.`);
      break;
    }
    // 로그 갱신에는 다음 픽스처를 넣는다 — 다른 모양의 로그로 갱신돼도 버티는지 본다.
    const [, nextLogs] = FIXTURES[(i + 1) % FIXTURES.length];
    runFixture(report, tool, name, logs, nextLogs);
  }

  return report.build();
}

// ── 픽스처 한 건 ────────────────────────────────────────────

function runFixture(report, tool, fixture, logs, nextLogs) {
  const began = now();

  const lifecycleOk = checkLifecycle(report, tool, fixture, logs, nextLogs);

  // 7. 결정성 — 생명주기가 정상일 때만 의미가 있다
  if (lifecycleOk) {
    checkDeterminism(report, tool, fixture, logs);
  }

  // 11. 실행 시간
  const elapsed = now() - began;
  if (elapsed > FIXTURE_BUDGET_MS) {
    report.fail(CHECK.DURATION,
      `${Math.round(elapsed)}ms가 걸려 픽스처당 제한(${FIXTURE_BUDGET_MS}ms)을 넘겼습니다.`, fixture);
  } else {
    report.pass(CHECK.DURATION, `${Math.round(elapsed)}ms`, fixture);
  }
}

/**
 * 4·5·6·8·9·10 — mount → activate → update → deactivate를 한 번 돌리며 본다.
 * activate가 정상이면 true.
 */
function checkLifecycle(report, tool, fixture, logs, nextLogs) {
  // 6. 입력 불변 — 도구에는 복제본을 넘기고, 넘기지 않은 원본과 대조한다.
  const given = safeClone(logs);
  const callbackErrors = [];

  const stage = createStage();
  const session = new ToolSession(tool, {
    filePath        : FILE_PATH,
    logs            : given === CLONE_FAILED ? logs : given,
    log             : () => {},
    onCallbackError : err => callbackErrors.push(err)
  });

  // mount까지는 우리가 만든 DOM이다. 관찰은 그 뒤, 도구를 부르기 직전에 시작한다.
  session.mount(stage);

  const timers = instrumentTimers();
  // 전역 스냅샷은 계측을 건 뒤에 뜬다. instrumentTimers가 addEventListener 등을
  // window의 own property로 얹기 때문에, 먼저 뜨면 우리 계측이 "도구가 추가한 전역"으로 잡힌다.
  const globalsBefore = globalKeys();
  // document에 건 observer는 shadow 안쪽 변경을 보고하지 않는다. 그래서 둘을 따로 건다:
  // ① document — 잡히는 변경은 모두 위반 (shadow host의 속성 변경 포함)
  // ② shadow root — 컨테이너 하위만 허용, 우리 <link> 제거·shadow root 직속 추가는 위반
  const docWatch    = watchMutations(document, null);
  const shadowWatch = watchMutations(session.shadowRoot, session.container);

  let activated = false;
  let syncOk    = true;

  // 4·5. activate 실행 · 동기성
  try {
    session.activate();
    activated = true;
    report.pass(CHECK.ACTIVATE, 'activate()가 예외 없이 완료했습니다.', fixture);
  } catch (err) {
    if (err instanceof ToolContractError) {
      syncOk = false;
      report.fail(CHECK.SYNC, err.message, fixture);
    } else {
      report.fail(CHECK.ACTIVATE, `activate()에서 예외가 발생했습니다: ${messageOf(err)}`, fixture);
    }
  }

  if (activated) {
    checkImmutable(report, fixture, given, logs, 'activate()');

    // 8. 로그 갱신 · 5. 동기성
    if (session.hasSubscribers) {
      const nextGiven = safeClone(nextLogs);
      try {
        session.update(nextGiven === CLONE_FAILED ? nextLogs : nextGiven);
        report.pass(CHECK.LOG_UPDATE, 'onLogUpdate 콜백이 예외 없이 완료했습니다.', fixture);
        checkImmutable(report, fixture, nextGiven, nextLogs, 'onLogUpdate 콜백');
      } catch (err) {
        if (err instanceof ToolContractError) {
          syncOk = false;
          report.fail(CHECK.SYNC, err.message, fixture);
        } else {
          report.fail(CHECK.LOG_UPDATE, `onLogUpdate 콜백에서 예외가 발생했습니다: ${messageOf(err)}`, fixture);
        }
      }
    } else {
      report.skip(CHECK.LOG_UPDATE, 'onLogUpdate를 구독하지 않습니다. 재실행 때마다 새로 activate됩니다.', fixture);
    }
  }

  const docOutside    = docWatch.stop();
  const shadowOutside = shadowWatch.stop();
  const newGlobals    = diffKeys(globalsBefore, globalKeys());

  // 9. 영역 격리 — activate가 터졌어도 그 전까지 만든 변경은 본다
  const outside = [...docOutside, ...shadowOutside];
  if (outside.length > 0) {
    report.fail(CHECK.ISOLATION, `getContainer() 밖의 DOM이 변경되었습니다: ${outside[0]}`, fixture);
  } else if (newGlobals.length > 0) {
    report.fail(CHECK.ISOLATION, `window에 전역이 추가되었습니다: ${newGlobals.join(', ')}`, fixture);
  } else {
    report.pass(CHECK.ISOLATION, '컨테이너 안에서만 그렸습니다.', fixture);
  }

  // 10. 정리 · 5. 동기성 — deactivate 후 타이머·전역 리스너가 남지 않아야 한다.
  // 컨테이너 비우기와 구독 해제는 ToolHost 몫이라 도구가 남긴 DOM 자체는 문제가 아니다.
  try {
    session.deactivate();
    const leaks = timers.outstanding();
    if (leaks.length > 0) {
      report.fail(CHECK.CLEANUP, `deactivate() 후에도 해제되지 않은 항목이 있습니다: ${leaks.join(', ')}`, fixture);
    } else if (activated) {
      report.pass(CHECK.CLEANUP, '남은 타이머·전역 리스너가 없습니다.', fixture);
    }
  } catch (err) {
    if (err instanceof ToolContractError) {
      syncOk = false;
      report.fail(CHECK.SYNC, err.message, fixture);
    } else {
      report.fail(CHECK.CLEANUP, `deactivate()에서 예외가 발생했습니다: ${messageOf(err)}`, fixture);
    }
  }

  if (syncOk && activated) {
    report.pass(CHECK.SYNC, 'activate·deactivate·onLogUpdate 콜백이 모두 동기입니다.', fixture);
  }

  // 검사는 클릭을 흉내 내지 않으므로 위젯 콜백 오류는 보통 없다. 생겼다면 activate 중
  // 도구가 직접 콜백을 부른 것이라 activate 실패로 본다.
  if (callbackErrors.length > 0) {
    report.fail(CHECK.ACTIVATE, `위젯 콜백에서 예외가 발생했습니다: ${messageOf(callbackErrors[0])}`, fixture);
  }

  timers.restore();
  stage.remove();
  return activated;
}

function checkImmutable(report, fixture, given, original, when) {
  if (given === CLONE_FAILED) {
    report.skip(CHECK.IMMUTABLE, '픽스처를 복제할 수 없어 검사하지 못했습니다.', fixture);
    return;
  }
  if (deepEqual(given, original)) {
    report.pass(CHECK.IMMUTABLE, '로그를 수정하지 않았습니다.', fixture);
  } else {
    report.fail(CHECK.IMMUTABLE, `${when} 실행 후 getLogs()가 준 로그가 변경되었습니다.`, fixture);
  }
}

/**
 * 7. 결정성 — 같은 로그로 activate → deactivate → activate를 새 컨테이너에 반복해
 * 그려진 DOM을 비교한다. 도구 객체는 실제처럼 재사용하므로, deactivate에서 상태를 비우지
 * 않아 두 번째 실행이 달라지는 경우도 여기서 잡힌다.
 */
function checkDeterminism(report, tool, fixture, logs) {
  const draw = () => {
    const stage = createStage();
    const session = new ToolSession(tool, { filePath: FILE_PATH, logs: safeCloneOr(logs), log: () => {} });
    session.mount(stage);
    try {
      session.activate();
      return session.container.innerHTML;
    } finally {
      session.deactivate();
      stage.remove();
    }
  };

  let a, b;
  try {
    a = draw();
    b = draw();
  } catch (err) {
    report.fail(CHECK.DETERMINISM, `다시 activate하는 중 예외가 발생했습니다: ${messageOf(err)}`, fixture);
    return;
  }

  if (a === b) {
    report.pass(CHECK.DETERMINISM, '같은 로그로 두 번 activate한 화면이 같습니다.', fixture);
    return;
  }
  report.fail(CHECK.DETERMINISM,
    `같은 로그로 두 번 activate한 화면이 다릅니다 (첫 차이: 문자 ${firstDiff(a, b)} 부근). ` +
    'Date.now()·Math.random()으로 만든 id나 좌표가 있는지, ' +
    '이전 실행의 상태를 deactivate()에서 비웠는지 확인하세요.', fixture);
}

/**
 * 화면에 보이지 않게 두되 document에는 붙인다. 완전히 떼어 두면 크기를 재는 도구가
 * 실제와 다르게 동작한다. 크기는 메인 패널 도구 영역과 비슷하게 준다.
 */
function createStage() {
  const stage = document.createElement('div');
  stage.setAttribute('style', 'position:absolute;left:-99999px;top:0;width:800px;height:600px;');
  document.body.appendChild(stage);
  return stage;
}

// ── 리포트 누적 ─────────────────────────────────────────────

const RANK = { pass: 0, skip: 1, warn: 2, fail: 3 };

/**
 * 항목별로 가장 나쁜 결과 하나만 남긴다.
 * 픽스처 5종을 돌리므로 그대로 쌓으면 같은 이름이 다섯 줄씩 나와 읽기 어렵다.
 * 리포트는 항상 11행이다 (실행되지 않은 항목은 skip).
 */
class Report {
  constructor(toolId) {
    this.toolId = toolId;
    this.map = new Map();
  }

  pass(name, message, fixture) { this._put(name, 'pass', message, fixture); }
  warn(name, message, fixture) { this._put(name, 'warn', message, fixture); }
  fail(name, message, fixture) { this._put(name, 'fail', message, fixture); }
  skip(name, message, fixture) { this._put(name, 'skip', message, fixture); }

  _put(name, status, message, fixture) {
    const prev = this.map.get(name);
    if (prev && RANK[prev.status] >= RANK[status]) {
      return;   // 이미 더 나쁜(혹은 같은) 결과가 있다 — 첫 실패 위치를 유지한다
    }
    this.map.set(name, { name, status, message, ...(fixture ? { fixture } : {}) });
  }

  /** 한 번도 기록되지 않은 항목을 skip으로 채운다 (형태 실패로 조기 종료한 경우 등) */
  _settle() {
    for (const name of Object.values(CHECK)) {
      if (!this.map.has(name)) {
        this.map.set(name, { name, status: 'skip', message: '실행되지 않았습니다.' });
      }
    }
  }

  build() {
    this._settle();

    // 선언 순서(=검사 번호 순)로 정렬해 리포트가 매번 같은 모양이 되게 한다
    const order = Object.values(CHECK);
    const checks = [...this.map.values()]
      .sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));

    return {
      toolId : this.toolId,
      ok     : !checks.some(check => check.status === 'fail'),
      checks
    };
  }
}

// ── 계측 ────────────────────────────────────────────────────

/**
 * root 아래 변경을 관찰하되 allowed(=도구 컨테이너) 하위 변경은 무시한다.
 * allowed가 null이면 모든 변경이 위반이다 (import 단계, document 관찰).
 * shadow root를 root로 넘기면 shadow 안쪽을 본다 — document 관찰로는 보이지 않는 곳이다.
 */
function watchMutations(root, allowed) {
  if (typeof MutationObserver === 'undefined' || !root) {
    return { stop: () => [] };
  }

  const violations = [];

  // 레코드는 비동기로 몰아서 온다. 그 사이 도구가 화면을 다시 그리며 예전 노드를 컨테이너에서
  // 떼어 냈을 수 있어서, 처리 시점의 contains()만 보면 "컨테이너 밖"으로 잘못 판정된다.
  // 그래서 컨테이너 안에 붙은 적이 있는 노드를 기억해 두고, 조상 사슬을 따라 판정한다.
  const inside = new WeakSet();
  const isAllowed = record => {
    if (!allowed) {
      return false;
    }
    for (let node = record.target; node; node = node.parentNode) {
      if (node === allowed || inside.has(node)) {
        if (record.type === 'childList') {
          record.addedNodes.forEach(added => inside.add(added));
        }
        return true;
      }
    }
    return false;
  };

  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (!isAllowed(record)) {
        violations.push(describeMutation(record));
      }
    }
  });

  observer.observe(root, {
    childList: true, subtree: true, attributes: true, characterData: true
  });

  return {
    stop() {
      // 아직 큐에 남은 레코드까지 받아야 마지막 변경을 놓치지 않는다
      observer.takeRecords().forEach(record => {
        if (!isAllowed(record)) {
          violations.push(describeMutation(record));
        }
      });
      observer.disconnect();
      return violations;
    }
  };
}

function describeMutation(record) {
  const target = nodeName(record.target);
  if (record.type === 'childList') {
    const added = [...record.addedNodes].map(nodeName).join(', ');
    return added
      ? `${target}에 ${added} 추가`
      : `${target}에서 노드 제거`;
  }
  if (record.type === 'attributes') {
    return `${target}의 ${record.attributeName} 속성 변경`;
  }
  return `${target}의 텍스트 변경`;
}

function nodeName(node) {
  if (!node) {
    return '알 수 없는 노드';
  }
  if (node === document.body) {
    return 'document.body';
  }
  if (node.nodeType === 11) {
    return 'shadow root';
  }
  if (node.nodeType === 3) {
    return '텍스트 노드';
  }
  const tag = (node.nodeName || '').toLowerCase();
  const id = node.id ? '#' + node.id : '';
  return `<${tag}${id}>`;
}

/**
 * setTimeout/setInterval과 window·document 리스너 등록을 세어, 해제되지 않은 것을 찾는다.
 * 검사 전용 패널에서만 도므로 전역을 잠시 바꿔도 안전하다.
 */
function instrumentTimers() {
  const originals = {
    setTimeout       : window.setTimeout,
    clearTimeout     : window.clearTimeout,
    setInterval      : window.setInterval,
    clearInterval    : window.clearInterval,
    winAdd           : window.addEventListener,
    winRemove        : window.removeEventListener,
    docAdd           : document.addEventListener,
    docRemove        : document.removeEventListener
  };

  const timeouts  = new Set();
  const intervals = new Set();
  const listeners = new Map();   // 'window:resize' → count

  window.setTimeout = function (...args) {
    const id = originals.setTimeout.apply(window, args);
    timeouts.add(id);
    return id;
  };
  window.clearTimeout = function (id) {
    timeouts.delete(id);
    return originals.clearTimeout.call(window, id);
  };
  window.setInterval = function (...args) {
    const id = originals.setInterval.apply(window, args);
    intervals.add(id);
    return id;
  };
  window.clearInterval = function (id) {
    intervals.delete(id);
    return originals.clearInterval.call(window, id);
  };

  const track = (scope, delta) => (type, ...rest) => {
    const key = `${scope}:${type}`;
    const next = (listeners.get(key) ?? 0) + delta;
    if (next <= 0) {
      listeners.delete(key);
    } else {
      listeners.set(key, next);
    }
    return rest;
  };

  const winAdd = track('window', 1);
  const winRemove = track('window', -1);
  const docAdd = track('document', 1);
  const docRemove = track('document', -1);

  window.addEventListener = function (type, ...rest) {
    winAdd(type);
    return originals.winAdd.call(window, type, ...rest);
  };
  window.removeEventListener = function (type, ...rest) {
    winRemove(type);
    return originals.winRemove.call(window, type, ...rest);
  };
  document.addEventListener = function (type, ...rest) {
    docAdd(type);
    return originals.docAdd.call(document, type, ...rest);
  };
  document.removeEventListener = function (type, ...rest) {
    docRemove(type);
    return originals.docRemove.call(document, type, ...rest);
  };

  return {
    outstanding() {
      const items = [];
      if (intervals.size) { items.push(`setInterval ${intervals.size}건`); }
      if (timeouts.size)  { items.push(`setTimeout ${timeouts.size}건`); }
      for (const [key, count] of listeners) {
        items.push(`${key} 리스너 ${count}건`);
      }
      return items;
    },
    restore() {
      // 검사 중 남은 타이머는 우리가 치운다. 안 그러면 다음 픽스처 결과에 섞인다.
      intervals.forEach(id => originals.clearInterval.call(window, id));
      timeouts.forEach(id => originals.clearTimeout.call(window, id));

      window.setTimeout    = originals.setTimeout;
      window.clearTimeout  = originals.clearTimeout;
      window.setInterval   = originals.setInterval;
      window.clearInterval = originals.clearInterval;
      window.addEventListener    = originals.winAdd;
      window.removeEventListener = originals.winRemove;
      document.addEventListener    = originals.docAdd;
      document.removeEventListener = originals.docRemove;
    }
  };
}

// ── 유틸 ────────────────────────────────────────────────────

const CLONE_FAILED = Symbol('clone-failed');

function safeClone(value) {
  try {
    return structuredClone(value);
  } catch {
    return CLONE_FAILED;
  }
}

function safeCloneOr(value) {
  const cloned = safeClone(value);
  return cloned === CLONE_FAILED ? value : cloned;
}

function globalKeys() {
  try {
    return new Set(Object.keys(window));
  } catch {
    return new Set();
  }
}

function diffKeys(before, after) {
  const added = [];
  for (const key of after) {
    if (!before.has(key)) {
      added.push(key);
    }
  }
  return added.slice(0, 5);
}

/** 순환 참조를 허용하는 깊은 비교 */
function deepEqual(a, b, seen = new Map()) {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }
  if (seen.get(a) === b) {
    return true;
  }
  seen.set(a, b);

  if (Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) {
    return false;
  }
  return keysA.every(key =>
    Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key], seen));
}

function firstDiff(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) {
      return i;
    }
  }
  return len;
}

function now() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
