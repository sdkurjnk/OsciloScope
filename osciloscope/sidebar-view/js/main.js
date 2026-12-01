'use strict';

/**
 * 사이드바 뷰 진입점
 *
 * 하는 일:
 * - 로그 파일 선택(SOURCE) / 렌더링 시작(START)
 * - 설치된 플러그인 목록 표시 — 이름·버전·설명은 확장이 plugin.json에서 읽어 보낸다
 * - 도구 관리 액션: 열기(✎) / 검사(✓)
 *
 * 사이드바는 도구 코드를 import하지 않는다. 목록을 여는 것만으로 모듈 최상위 코드가
 * 실행되지 않게 하기 위해서다. 도구 실행은 메인 패널, 검사는 검사 패널이 맡는다.
 */

import { createApiTable, CommandTypes, ToolErrorPhase } from '../../js/ApiTable.js';
import { toListEntry } from '../../tool-host/ToolLoader.js';

// API를 잡고 전역에서 지운다 (설계문서 3.3).
const vscode = acquireVsCodeApi();
delete window.acquireVsCodeApi;

// 확장과의 통신은 전부 이 테이블을 거친다 (FE-API Table).
const api = createApiTable(vscode);

const el = {
  srcRow   : document.getElementById('srcRow'),
  srcName  : document.getElementById('srcName'),
  pickBtn  : document.getElementById('pickBtn'),
  startBtn : document.getElementById('startBtn'),
  list     : document.getElementById('toolList')
};

const state = {
  hasLogFile : false,
  selectedId : null,
  tools      : [],          // toListEntry 결과
  checks     : new Map(),   // toolId → 'pass' | 'warn' | 'fail' | 'running'
  reasons    : new Map()    // toolId → 실행 중 오류 메시지 (메인 패널이 보낸 TOOL_ERROR)
};

// 실행을 막을 만큼 심각한 실행 오류. 위젯 콜백·deactivate 실패는 화면이 이미 떴거나
// 정리 단계라 경고로만 표시하고 다시 실행할 수 있게 둔다.
const BLOCKING_PHASES = new Set([ToolErrorPhase.LOAD, ToolErrorPhase.ACTIVATE, ToolErrorPhase.UPDATE]);

// --- 발신 ---

el.pickBtn.addEventListener('click', () => api.selectLogFile());

// 선택 상태는 selectTool로도 보내지만, START에도 실어 불일치를 없앤다 (설계문서 9.2)
el.startBtn.addEventListener('click', () => {
  api.startRender(state.selectedId ?? undefined);
});

api.getToolsList();

// --- 수신 라우팅 ---

api.route({
  [CommandTypes.LOG_FILE_LOADED]: onLogFileLoaded,
  [CommandTypes.TOOLS_LIST]:      onToolsList,

  // 전역 저장소 변경 알림. 목록을 직접 받지 않고 다시 요청한다.
  [CommandTypes.TOOLS_CHANGED]:   () => api.getToolsList(),

  [CommandTypes.VALIDATION_RESULT]: onValidationResult,
  [CommandTypes.TOOL_ERROR]:        onToolError
});

function onLogFileLoaded(payload) {
  if (!payload || !payload.fileName) {
    return;
  }
  state.hasLogFile = true;
  el.srcName.textContent = payload.fileName;
  el.srcRow.classList.add('set');
  el.srcRow.title = payload.filePath || '';
  syncStart();
}

function onToolsList(payload) {
  // 실패한 것(plugin.json 오류, hostApi 비호환, 진입 파일 없음)도 사유와 함께 목록에 남는다.
  state.tools = (payload?.tools || []).map(toListEntry);

  // 선택했던 도구가 사라졌거나 깨졌으면 선택을 푼다
  const current = state.tools.find(tool => tool.id === state.selectedId);
  if (!current || !current.ok) {
    state.selectedId = null;
  }

  renderList();
  syncStart();
}

function onValidationResult(report) {
  if (!report || !report.toolId) {
    return;
  }
  const status = report.ok
    ? (report.checks?.some(check => check.status === 'warn') ? 'warn' : 'pass')
    : 'fail';
  state.checks.set(report.toolId, status);
  // 다시 검사했으면 이전 실행 오류는 그 결과로 대신한다
  state.reasons.delete(report.toolId);

  // 이미 선택해 둔 도구가 재검사에서 fail이 되면 선택을 푼다
  if (status === 'fail' && state.selectedId === report.toolId) {
    deselect();
  }

  renderList();
  syncStart();
}

/**
 * 메인 패널에서 도구가 실패했다 (확장이 중계). 로드·activate·갱신 실패는 다시 실행해도
 * 같으므로 막고, 위젯 콜백·deactivate 실패는 경고로만 남긴다.
 */
function onToolError(payload) {
  if (!payload || !payload.toolId) {
    return;
  }
  const blocking = BLOCKING_PHASES.has(payload.phase);
  state.checks.set(payload.toolId, blocking ? 'fail' : 'warn');
  state.reasons.set(payload.toolId, `실행 중 오류 (${payload.phase}): ${payload.message}`);

  if (blocking && state.selectedId === payload.toolId) {
    deselect();
  }

  renderList();
  syncStart();
}

// --- 렌더 ---

function renderList() {
  el.list.textContent = '';

  if (state.tools.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'tool-empty';
    empty.textContent = '설치된 도구가 없습니다';
    el.list.appendChild(empty);
    return;
  }

  for (const tool of state.tools) {
    el.list.appendChild(createRow(tool));
  }
}

function createRow(tool) {
  const broken = !tool.ok;
  const failed = isFailed(tool.id);
  // 검사·실행에서 fail이 난 도구는 깨진 도구와 같이 취급한다. 결과 아이콘만 그리고
  // 실행을 막지 않으면, fail을 보고도 그대로 렌더할 수 있어 검사를 신뢰할 수 없게 된다.
  const blocked = broken || failed;

  const item = document.createElement('label');
  item.className = 'tool-item' + (blocked ? ' broken' : '') +
                   (tool.id === state.selectedId ? ' selected' : '');

  const radio = document.createElement('input');
  radio.type = 'radio';
  radio.name = 'osc-tool';
  radio.checked = tool.id === state.selectedId;
  radio.disabled = blocked;
  radio.addEventListener('change', () => selectTool(tool.id));
  item.appendChild(radio);

  const main = document.createElement('div');
  main.className = 'tool-main';

  const line = document.createElement('div');
  line.className = 'tool-line';

  const name = document.createElement('span');
  name.className = 'tn';
  name.textContent = tool.name || tool.id;   // plugin.json을 못 읽었으면 id가 남는다
  line.appendChild(name);

  if (tool.version) {
    const version = document.createElement('span');
    version.className = 'tool-ver';
    version.textContent = 'v' + tool.version;
    line.appendChild(version);
  }
  if (tool.source === 'builtin') {
    line.appendChild(badge('기본', 'builtin'));
  }

  main.appendChild(line);

  // 설명 또는 오류 사유. 확장·도구가 준 문자열이라 textContent로 넣는다.
  const reason = broken ? tool.error
               : failed ? (state.reasons.get(tool.id) ?? '유효성 검사에 실패해 실행할 수 없습니다. 고친 뒤 다시 검사하세요.')
               : null;
  const sub = reason ?? tool.description;
  if (sub) {
    const subEl = document.createElement('div');
    subEl.className = 'tool-sub' + (blocked ? ' err' : '');
    subEl.textContent = sub;
    main.appendChild(subEl);
  }

  item.appendChild(main);
  item.appendChild(checkIcon(tool.id));
  item.appendChild(actions(tool, broken));

  item.title = reason ?? state.reasons.get(tool.id) ?? (tool.description || tool.id);
  return item;
}

/** 검사 결과 아이콘. 상세 리포트는 확장이 출력 채널에 띄운다 (설계문서 7.5) */
function checkIcon(toolId) {
  const status = state.checks.get(toolId);
  const icon = document.createElement('span');
  icon.className = 'tool-check' + (status ? ' ' + status : '');
  icon.textContent = { pass: '✓', warn: '!', fail: '✕', running: '…' }[status] ?? '';
  if (status) {
    icon.title = {
      pass: '검사 통과', warn: '경고 있음', fail: '실패', running: '검사 중'
    }[status];
  }
  return icon;
}

function actions(tool, broken) {
  const wrap = document.createElement('span');
  wrap.className = 'tool-acts';

  // 깨진 도구도 열 수는 있어야 한다 — 원인을 봐야 고친다
  wrap.appendChild(actButton('✎', '진입 파일 열기', () => api.openTool(tool.id)));

  if (!broken) {
    wrap.appendChild(actButton('✓', '유효성 검사', () => {
      state.checks.set(tool.id, 'running');
      renderList();
      api.validateTool(tool.id);
    }));
  }

  return wrap;
}

function actButton(text, title, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'act-btn';
  button.textContent = text;
  button.title = title;
  button.addEventListener('click', event => {
    // 행 전체가 <label>이라 막지 않으면 라디오까지 눌린다
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}

function badge(text, cls) {
  const span = document.createElement('span');
  span.className = 'tool-badge ' + cls;
  span.textContent = text;
  return span;
}

// --- 상태 ---

function isFailed(toolId) {
  return state.checks.get(toolId) === 'fail';
}

function deselect() {
  state.selectedId = null;
  api.selectTool(undefined);
}

function selectTool(toolId) {
  if (isFailed(toolId)) {
    renderList();   // 라디오가 눌린 것처럼 보이는 상태를 되돌린다
    return;
  }
  state.selectedId = toolId;
  api.selectTool(toolId);
  renderList();
  syncStart();
}

/**
 * START 조건: 로그 파일이 있고, 선택한 도구가 fail이 아닐 것.
 *
 * 도구를 안 골랐으면 확장이 기본 도구로 떨어뜨리므로 그대로 열어 준다.
 * 미검사(아이콘 없음) 상태까지 막지 않는 이유는 검사 결과가 세션 메모리에만 있어서다 —
 * 사이드바를 접었다 펴면 전부 미검사로 돌아가 START가 잠긴다.
 */
function syncStart() {
  const selectedFailed = state.selectedId !== null && isFailed(state.selectedId);
  el.startBtn.disabled = !state.hasLogFile || selectedFailed;
}
