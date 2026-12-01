'use strict';

/**
 * VisualizerApp
 * - 메인 패널의 흐름 조율: 메시지 수신 → 경로 요청 → 도구 로드 → mount → activate
 *
 * 화면은 전부 도구가 그리고, 여기는 도구를 불러와 생명주기(ToolSession)를 돌리는 역할만 한다.
 *
 * START 재실행 규칙 (UPDATE_ALL_DATA를 받았을 때):
 * - 실행 중인 도구와 플러그인·uri·mtime이 모두 같고 onLogUpdate 구독자가 있음
 *     → 다시 import·activate하지 않고 session.update(rawLogs)
 * - 위와 같지만 구독자가 없음 → 같은 모듈로 deactivate → activate
 * - 플러그인·uri가 다르거나 mtime이 다름(파일 수정) → 이전 세션 정리 → 새로 import → activate
 */

import { createApiTable, CommandTypes, ToolErrorPhase } from './ApiTable.js';
import { messageOf } from './util.js';
import { loadToolForRun } from '../tool-host/ToolLoader.js';
import { ToolSession, ToolContractError } from '../tool-host/ToolHost.js';

export class VisualizerApp {
  constructor() {
    // 도구를 import하기 전에 우리가 먼저 API를 잡고 전역에서 지운다 (설계문서 3.3).
    // acquireVsCodeApi()는 한 번만 호출할 수 있으므로, 이렇게 하면 도구는 확장으로
    // 메시지를 보낼 수 없다 — 확장 ↔ 웹뷰 통신을 우리 코드가 독점한다.
    this._vscode = typeof acquireVsCodeApi !== 'undefined' ? acquireVsCodeApi() : null;
    if (typeof window !== 'undefined') {
      delete window.acquireVsCodeApi;
    }

    // 확장과의 통신은 전부 이 테이블을 거친다 (FE-API Table).
    this._api = createApiTable(this._vscode);

    this._session  = null;   // 현재 실행 중인 ToolSession
    this._current  = null;   // { pluginName, uri, mtime, tool } — 재실행 규칙의 비교 대상
    this._filePath = '';
    this._runSeq   = 0;      // 늦게 끝난 이전 실행을 버리기 위한 순번

    // REQUEST_TOOL_PATH 응답 대기. TOOL_PATH에는 요청 id가 없으므로 플러그인 이름으로 짝짓는다.
    this._pathWaiters = new Map();   // pluginName → resolve[]
  }

  init() {
    // 수신 라우팅을 테이블에 등록한다 (command → handler).
    this._api.route({
      [CommandTypes.LOG_FILE_LOADED]: payload => {
        const { filePath } = payload;
        if (filePath) {
          this._filePath = filePath;
          this._setPath(filePath);
        }
      },
      // await를 기다리지 않는다. 핸들러를 붙잡고 있으면 그 사이 도착한 메시지가
      // 밀리기 때문. 순번(_runSeq)으로 경쟁만 정리한다.
      [CommandTypes.UPDATE_ALL_DATA]: payload => this._run(payload),
      [CommandTypes.TOOL_PATH]:       payload => this._resolvePath(payload)
    });

    this._setStatus('로드 중', 'loading');
    this._api.uiReady();
  }

  // --- 실행 ---

  async _run(payload) {
    const seq        = ++this._runSeq;
    const pluginName = payload.tool?.pluginName || payload.tool?.id || '';
    const rawLogs    = payload.rawLogs || [];

    this._filePath = payload.filePath || this._filePath;
    this._setPath(this._filePath);
    this._setStatus('도구 로드 중', 'loading');

    let path;
    try {
      path = await this._requestPath(pluginName);
    } catch (err) {
      if (seq === this._runSeq) {
        this._stopSession();
        this._fail(pluginName, ToolErrorPhase.LOAD, err);
      }
      return;
    }
    if (seq !== this._runSeq) {
      return;   // 그 사이 새 START가 들어왔다
    }

    const current = this._current;
    const sameTool = current && this._session &&
                     current.pluginName === pluginName &&
                     current.uri === path.uri &&
                     current.mtime === path.mtime;

    // 1) 같은 도구·같은 파일 + 구독자 있음 → 갱신만
    if (sameTool && this._session.hasSubscribers) {
      try {
        this._session.update(rawLogs, this._filePath);
      } catch (err) {
        this._stopSession();
        this._fail(pluginName, ToolErrorPhase.UPDATE, err);
        return;
      }
      this._setStatus('연결됨', 'connected');
      return;
    }

    // 2) 이전 세션 정리. 타이머·리스너를 쓴 도구가 남아 있으면 새 화면 위에서 계속 돈다.
    this._stopSession();

    // 3) 같은 도구·같은 파일이면 이미 불러온 모듈을 재사용, 아니면 새로 import
    let tool;
    if (sameTool) {
      tool = current.tool;
    } else {
      try {
        tool = await loadToolForRun(path.uri, path.mtime, pluginName);
      } catch (err) {
        if (seq === this._runSeq) {
          this._fail(pluginName, ToolErrorPhase.LOAD, err);
        }
        return;
      }
      if (seq !== this._runSeq) {
        return;
      }
    }

    this._start(pluginName, path, tool, rawLogs);
  }

  _start(pluginName, path, tool, rawLogs) {
    const root = this._mount();
    root.textContent = '';   // 이전 실패 안내가 남아 있을 수 있다

    const session = new ToolSession(tool, {
      filePath        : this._filePath,
      logs            : rawLogs,
      log             : msg => console.log(`[${pluginName}] ${msg}`),
      onCallbackError : err => this._reportCallbackError(pluginName, err)
    });

    session.mount(root);

    try {
      session.activate();
    } catch (err) {
      // 도구가 절반쯤 그리다 터졌을 수 있으므로 세션째 걷어내고 안내로 갈아끼운다.
      this._safeDeactivate(session, pluginName);
      this._fail(pluginName, ToolErrorPhase.ACTIVATE, err);
      return;
    }

    this._session = session;
    this._current = { pluginName, uri: path.uri, mtime: path.mtime, tool };
    this._setToolName(session.metadata);
    this._setStatus('연결됨', 'connected');
  }

  /** 현재 세션을 정리한다. deactivate가 실패해도 화면은 비우고 사이드바에 알린다. */
  _stopSession() {
    if (!this._session) {
      return;
    }
    const session = this._session;
    this._session = null;
    this._safeDeactivate(session, this._current?.pluginName ?? '');
  }

  _safeDeactivate(session, pluginName) {
    try {
      session.deactivate();
    } catch (err) {
      console.error(`[VisualizerApp] deactivate 실패 (${pluginName}):`, err);
      this._api.toolError({ toolId: pluginName, message: messageOf(err), phase: ToolErrorPhase.DEACTIVATE });
    }
  }

  // --- 경로 요청 ---

  /** 플러그인 이름으로 이 웹뷰 기준 경로를 요청한다. 오류 응답이면 던진다. */
  _requestPath(pluginName) {
    if (!pluginName) {
      return Promise.reject(new Error('실행할 플러그인이 지정되지 않았습니다.'));
    }
    return new Promise((resolve, reject) => {
      const waiters = this._pathWaiters.get(pluginName) || [];
      waiters.push(answer => (answer.error ? reject(new Error(answer.error)) : resolve(answer)));
      this._pathWaiters.set(pluginName, waiters);
      this._api.requestToolPath(pluginName);
    });
  }

  /** TOOL_PATH 수신. 같은 이름으로 기다리던 요청을 모두 끝낸다. */
  _resolvePath(answer) {
    const waiters = this._pathWaiters.get(answer.pluginName);
    if (!waiters) {
      return;
    }
    this._pathWaiters.delete(answer.pluginName);
    waiters.forEach(done => done(answer));
  }

  // --- 실패 처리 ---

  /**
   * 위젯 콜백(onSelect 등) 실패. 도구 화면은 그대로 두고 상태 배지와 사이드바로만 알린다 —
   * 클릭 하나가 실패했다고 이미 그려진 화면을 지울 이유는 없다.
   */
  _reportCallbackError(pluginName, err) {
    const message = messageOf(err);
    console.error(`[VisualizerApp] 위젯 콜백 실패 (${pluginName}):`, err);
    this._setStatus('콜백 오류', 'error');
    this._api.toolError({ toolId: pluginName, message, phase: ToolErrorPhase.CALLBACK });
  }

  _fail(pluginName, phase, err) {
    const message = messageOf(err);
    console.error(`[VisualizerApp] 도구 실패 (${pluginName} / ${phase}):`, err);

    this._current = null;   // 다음 START는 새로 불러온다
    this._setToolName(null);
    this._setStatus('실행 실패', 'error');
    this._renderError(phase, message, err instanceof ToolContractError);

    this._api.toolError({ toolId: pluginName, message, phase });
  }

  _renderError(phase, message, contractViolation) {
    const labels = {
      [ToolErrorPhase.LOAD]       : '도구를 불러오지 못했습니다',
      [ToolErrorPhase.ACTIVATE]   : contractViolation ? 'activate()가 계약을 지키지 않았습니다'
                                                      : 'activate() 실행 중 오류가 발생했습니다',
      [ToolErrorPhase.UPDATE]     : '로그 갱신(onLogUpdate) 처리 중 오류가 발생했습니다',
      [ToolErrorPhase.DEACTIVATE] : 'deactivate() 실행 중 오류가 발생했습니다'
    };

    const root = this._mount();
    root.textContent = '';

    const box = document.createElement('div');
    box.className = 'tool-error';

    const icon = document.createElement('div');
    icon.className = 'te-ico';
    icon.textContent = '⚠';

    const title = document.createElement('div');
    title.textContent = labels[phase] || '도구 실행에 실패했습니다';

    // 오류 메시지에 도구 코드 조각이 섞여 들어올 수 있으므로 textContent로 넣는다.
    const detail = document.createElement('div');
    detail.className = 'te-msg';
    detail.textContent = message;

    box.appendChild(icon);
    box.appendChild(title);
    box.appendChild(detail);
    root.appendChild(box);
  }

  // --- DOM ---

  _mount() {
    return document.getElementById('pluginRoot');
  }

  _setPath(filePath) {
    const el = document.getElementById('hdrPath');
    if (el && filePath) {
      el.textContent = filePath;
    }
  }

  /** 헤더의 도구명. 실행 중인 도구의 metadata로 채운다. */
  _setToolName(metadata) {
    const el = document.getElementById('hdrTool');
    if (!el) {
      return;
    }
    el.textContent = metadata ? `${metadata.name} v${metadata.version}` : '';
  }

  _setStatus(text, cls) {
    const el = document.getElementById('badge');
    if (!el) {
      return;
    }
    el.textContent = text;
    el.className = 'badge ' + (cls || 'waiting');
  }
}
