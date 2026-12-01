'use strict';

/**
 * ToolHost
 * - Tool API Table(Host API)을 구현한다. 도구에 넘길 ToolHostApi를 만들고,
 *   mount → activate → update → deactivate 생명주기를 관리한다.
 *   계약 정본: assets/templates/osciloscope-tool.d.ts
 *
 * 여기가 도구와 우리 앱 사이의 유일한 접점이다. 도구는 ToolHostApi로 받은 것만 쓸 수 있고,
 * acquireVsCodeApi·fs·네트워크로 가는 통로는 담지 않는다.
 *
 * 화면 격리: 도구마다 shadow root(open)를 만들고 그 안의 div를 getContainer()로 준다.
 * 바깥 페이지 스타일이 도구에 들어가지 않고, 도구의 <style>도 바깥으로 새지 않는다.
 * 같은 JS 실행 환경이라 closed로 해도 보안 이득이 없고, open이어야 검사기 관찰과
 * DevTools 디버깅이 된다.
 *
 * 검사기(ToolValidator)도 같은 ToolSession을 쓴다. 검사와 실제 실행이 다른 경로를 타면
 * "검사는 통과했는데 실행하면 깨진다"가 생기기 때문이다.
 */

import { HOST_API_VERSION } from '../js/constants.js';
import { layout } from './widgets/LayoutWidget.js';
import { varList } from './widgets/VarListWidget.js';
import { timeline } from './widgets/TimelineWidget.js';

export { HOST_API_VERSION };

/** shadow root마다 넣는 위젯 스타일. 이 모듈 기준 상대 경로라 확장이 경로를 계산할 필요가 없다. */
export const WIDGETS_CSS_URL = new URL('./widgets/widgets.css', import.meta.url).href;

// --- helpers ---

/**
 * RawLog → varKey.
 * var_id(소유 프레임)로 키잉하므로, 수정 프레임(call_id)이 달라도 소유 프레임이 같으면
 * 같은 변수로 묶인다. var_id가 null인 구버전 로그는 이름만으로 폴백한다 (legacy 픽스처).
 */
export function varKeyOf(log) {
  if (!log) {
    return '';
  }
  if (log.var_id === null || log.var_id === undefined) {
    return String(log.name);
  }
  return `${log.name}@${log.var_id}`;
}

/** RawLog → 'Global' | 'Local' */
export function groupOf(log) {
  return log && log.domain === 'GLOBAL' ? 'Global' : 'Local';
}

/**
 * HTML 특수문자 이스케이프.
 * 표준 위젯은 전부 textContent를 쓰므로 필요 없지만, 도구가 직접 innerHTML을 쓸 때를
 * 위해 제공한다 — 없으면 각자 엉성하게 구현하게 된다.
 */
export function escape(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const helpers = Object.freeze({ varKeyOf, groupOf, escape });

/**
 * 현재 VS Code 테마. body에 붙는 vscode-* 클래스로 판별한다.
 * 검사 패널처럼 body 클래스가 없는 곳에서는 'dark'로 떨어진다.
 */
export function detectTheme() {
  const cls = (typeof document !== 'undefined' && document.body && document.body.className) || '';
  if (cls.includes('vscode-high-contrast')) {
    return 'high-contrast';
  }
  if (cls.includes('vscode-light')) {
    return 'light';
  }
  return 'dark';
}

// --- 계약 검사 ---

/**
 * 도구가 계약을 어긴 경우(Promise 반환 등)의 오류. 일반 예외와 구분해야 검사기가
 * "실행 실패"와 "동기성 위반"을 다른 항목으로 기록할 수 있다.
 */
export class ToolContractError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolContractError';
  }
}

/** 반환값이 Promise인지 (동기성 검사) */
export function isThenable(value) {
  return !!value && (typeof value === 'object' || typeof value === 'function') &&
         typeof value.then === 'function';
}

/**
 * 도구 객체가 Tool 인터페이스대로 생겼는지 본다. 문제가 없으면 null, 있으면 사유 문자열.
 * expectedId를 주면 metadata.id와 플러그인 id 일치까지 확인한다.
 */
export function shapeError(tool, expectedId) {
  if (!tool || typeof tool !== 'object') {
    return 'default export가 객체가 아닙니다.';
  }
  const metadata = tool.metadata;
  if (!metadata || typeof metadata !== 'object') {
    return 'metadata가 없습니다.';
  }
  for (const field of ['id', 'name', 'version']) {
    if (typeof metadata[field] !== 'string' || metadata[field] === '') {
      return `metadata.${field}가 없거나 문자열이 아닙니다.`;
    }
  }
  if (typeof metadata.description !== 'string') {
    return 'metadata.description이 문자열이 아닙니다. 설명이 없으면 빈 문자열을 쓰세요.';
  }
  if (typeof tool.activate !== 'function') {
    return 'activate가 함수가 아닙니다.';
  }
  if (typeof tool.deactivate !== 'function') {
    return 'deactivate가 함수가 아닙니다.';
  }
  if (expectedId && metadata.id !== expectedId) {
    return `metadata.id("${metadata.id}")와 플러그인 id("${expectedId}")가 다릅니다.`;
  }
  return null;
}

/** 도구 함수를 부르고, Promise를 돌려주면 계약 위반으로 던진다. 예외는 그대로 올린다. */
function callSync(label, fn) {
  const result = fn();
  if (isThenable(result)) {
    // 거부된 Promise가 처리되지 않은 채 남아 콘솔을 어지럽히지 않게 삼킨다.
    result.then(undefined, () => {});
    throw new ToolContractError(`${label}가 Promise를 반환했습니다. 도구 함수는 동기여야 합니다.`);
  }
  return result;
}

// --- 생명주기 ---

/**
 * 도구 한 번의 실행을 감싼다. 도구 객체는 모듈 싱글턴이라 실행마다 재사용된다.
 *
 *   const session = new ToolSession(tool, { filePath, logs, log, onCallbackError });
 *   session.mount(parentEl);     // shadow host + shadow root + <link> + 컨테이너
 *   session.activate();          // tool.activate(api)
 *   session.update(newLogs);     // onLogUpdate 구독자 호출 (START 재실행)
 *   session.deactivate();        // tool.deactivate() + 구독 해제 + shadow host 제거
 *
 * mount와 activate를 나눈 이유: 검사기가 "우리가 만든 DOM"(shadow host·<link>)과
 * "도구가 만든 DOM"을 구분하려면 shadow root를 만든 뒤, 도구를 부르기 전에 관찰을
 * 시작해야 한다.
 *
 * activate·update·deactivate는 도구가 던진 예외(또는 ToolContractError)를 그대로 올린다.
 * 호출자가 단계(phase)별로 처리한다. 위젯 콜백(varList onSelect)의 예외는 우리 호출 스택을
 * 거치지 않으므로 onCallbackError로 따로 보고한다.
 */
export class ToolSession {
  constructor(tool, { filePath, logs, log, onCallbackError } = {}) {
    this._tool            = tool;
    this._filePath        = filePath ?? '';
    this._logs            = Array.isArray(logs) ? logs : [];
    this._log             = typeof log === 'function' ? log : () => {};
    this._onCallbackError = typeof onCallbackError === 'function' ? onCallbackError : () => {};
    this._subscribers     = new Set();

    this._hostEl    = null;
    this._shadow    = null;
    this._container = null;
    this._state     = 'idle';   // idle → mounted → active → closed
  }

  get metadata() {
    return this._tool && this._tool.metadata ? this._tool.metadata : null;
  }

  /** 도구가 그리는 영역 (getContainer()와 같은 노드). mount 전에는 null. */
  get container() {
    return this._container;
  }

  /** 검사기가 shadow 안쪽 변경을 관찰하는 데 쓴다. */
  get shadowRoot() {
    return this._shadow;
  }

  /** document에 붙은 shadow host. 검사기가 "우리가 만든 노드"로 구분하는 데 쓴다. */
  get hostElement() {
    return this._hostEl;
  }

  /** onLogUpdate 구독자가 있는지. START 재실행 규칙에서 갱신/재활성화를 가른다. */
  get hasSubscribers() {
    return this._subscribers.size > 0;
  }

  get isActive() {
    return this._state === 'active';
  }

  /**
   * parentEl 안에 shadow host를 만들고 도구 컨테이너를 준비한다.
   *
   * host 크기는 인라인으로 준다. 검사 패널은 layout.css를 로드하지 않으므로, 클래스에만
   * 의존하면 메인 패널과 검사 패널에서 컨테이너 크기가 달라진다.
   */
  mount(parentEl) {
    if (this._state !== 'idle') {
      throw new Error('ToolSession.mount()는 한 번만 부를 수 있습니다.');
    }

    const hostEl = document.createElement('div');
    hostEl.className = 'osc-tool-host';
    hostEl.style.cssText = 'display:block;height:100%';

    const shadow = hostEl.attachShadow({ mode: 'open' });

    // fetch + adoptedStyleSheets는 CSP(connect-src 'none')에 막힌다. <link>는 style-src로 허용된다.
    const link = document.createElement('link');
    link.rel  = 'stylesheet';
    link.href = WIDGETS_CSS_URL;

    const container = document.createElement('div');
    container.className = 'osc-tool-root';

    shadow.appendChild(link);
    shadow.appendChild(container);
    parentEl.appendChild(hostEl);

    this._hostEl    = hostEl;
    this._shadow    = shadow;
    this._container = container;
    this._state     = 'mounted';
    return container;
  }

  /** tool.activate(api). 던지면 호출자가 ACTIVATE 단계 실패로 처리한다. */
  activate() {
    if (this._state !== 'mounted') {
      throw new Error('ToolSession.activate()는 mount() 다음에 한 번만 부를 수 있습니다.');
    }
    this._state = 'active';
    const api = this._createApi();
    callSync('activate()', () => this._tool.activate(api));
  }

  /**
   * 로그 갱신. 구독자를 등록 순서대로 부르고, 처음 실패한 곳에서 던진다.
   * filePath를 주면 getFilePath()도 함께 바뀐다 (다른 로그 파일로 START 재실행).
   */
  update(logs, filePath) {
    if (this._state !== 'active') {
      return;
    }
    this._logs = Array.isArray(logs) ? logs : [];
    if (filePath !== undefined) {
      this._filePath = filePath ?? '';
    }
    for (const cb of [...this._subscribers]) {
      callSync('onLogUpdate 콜백', () => cb(this._logs));
    }
  }

  /**
   * tool.deactivate()를 부르고 구독 해제·shadow host 제거까지 끝낸다.
   * 도구가 던져도 정리는 반드시 끝내고, 그다음 예외를 다시 올린다.
   */
  deactivate() {
    if (this._state === 'closed') {
      return;
    }
    const wasActive = this._state === 'active';
    this._state = 'closed';

    try {
      if (wasActive) {
        callSync('deactivate()', () => this._tool.deactivate());
      }
    } finally {
      this._subscribers.clear();
      if (this._hostEl) {
        this._hostEl.remove();
      }
      this._hostEl    = null;
      this._shadow    = null;
      this._container = null;
    }
  }

  // --- ToolHostApi ---

  _createApi() {
    const session = this;

    return Object.freeze({
      apiVersion : HOST_API_VERSION,

      getLogs() {
        return session._logs;
      },

      onLogUpdate(cb) {
        if (typeof cb !== 'function' || session._state !== 'active') {
          // deactivate 후 구독은 받지 않는다.
          return () => {};
        }
        session._subscribers.add(cb);
        return () => session._subscribers.delete(cb);
      },

      getContainer() {
        return session._container;
      },

      getFilePath() {
        return session._filePath;
      },

      getTheme() {
        return detectTheme();
      },

      log(message) {
        session._log(String(message));
      },

      helpers,
      widgets: session._createWidgets()
    });
  }

  /**
   * 표준 위젯. varList의 onSelect는 클릭 핸들러 안에서 불리므로 예외가 우리 스택을 거치지 않고
   * 그대로면 아무도 모르게 사라진다. 여기서 감싸 onCallbackError로 보고한다.
   * (도구가 자기 DOM에 직접 건 리스너는 감쌀 수 없다.)
   */
  _createWidgets() {
    const session = this;

    const guard = (label, fn) => (...args) => {
      if (session._state !== 'active') {
        return;   // 종료된 세션의 잔여 클릭은 무시한다
      }
      try {
        callSync(label, () => fn(...args));
      } catch (err) {
        session._onCallbackError(err);
      }
    };

    return Object.freeze({
      layout,
      timeline,
      varList(el, groups, opts) {
        const onSelect = opts && typeof opts.onSelect === 'function'
          ? guard('varList onSelect 콜백', opts.onSelect)
          : undefined;
        return varList(el, groups, { ...(opts || {}), onSelect });
      }
    });
  }
}
