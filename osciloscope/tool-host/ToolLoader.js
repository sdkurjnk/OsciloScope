'use strict';

/**
 * ToolLoader
 * - 실행할 도구를 import한다.
 *
 * 경로는 웹뷰가 디스크에서 찾지 않는다. 플러그인 이름으로 확장에 요청(REQUEST_TOOL_PATH)하면
 * 확장(ToolRegistry)이 installed.json에서 찾아 **이 웹뷰 기준** URI와 mtime을 돌려준다
 * (TOOL_PATH). 여기서는 그 URI를 import만 한다.
 *
 * 목록(이름·버전·설명)은 확장이 plugin.json에서 읽어 TOOLS_LIST로 보내므로, 목록을 만들려고
 * 도구 코드를 import하지 않는다 — 사이드바를 여는 것만으로 모듈 최상위 코드가 돌지 않는다.
 */

import { shapeError } from './ToolHost.js';
import { messageOf } from '../js/util.js';

/**
 * 도구 모듈을 불러온다.
 *
 * ESM 모듈 캐시는 지울 수 없으므로 URL에 ?v=mtime을 붙여 다른 모듈로 만든다.
 * 진입 파일의 mtime을 쓰므로 파일이 그대로면 같은 모듈을 재사용하고, 수정됐을 때만
 * 새 코드를 불러온다.
 */
export async function importTool(uri, mtime) {
  const module = await import(/* @vite-ignore */ withVersion(uri, mtime));
  return module?.default;
}

/**
 * 캐시 무효화용 쿼리를 안전하게 붙인다.
 * asWebviewUri가 만든 URL에 이미 쿼리가 들어 있는 경우가 있어서, 무조건 '?'를 붙이면
 * 두 번째 '?'가 되어 로드에 실패한다.
 */
export function withVersion(uri, version) {
  if (version === undefined || version === null || version === '') {
    return uri;
  }
  const separator = String(uri).includes('?') ? '&' : '?';
  return `${uri}${separator}v=${encodeURIComponent(version)}`;
}

/**
 * 실행할 도구를 불러온다. **실패하면 던진다** — 호출자가 TOOL_ERROR(phase: 'load')로
 * 처리해야 하기 때문이다.
 */
export async function loadToolForRun(uri, mtime, expectedId) {
  if (!uri) {
    throw new Error('도구 경로가 없습니다.');
  }

  let tool;
  try {
    tool = await importTool(uri, mtime);
  } catch (err) {
    throw new Error(`도구를 불러오지 못했습니다: ${messageOf(err)}`);
  }

  const problem = shapeError(tool, expectedId);
  if (problem) {
    throw new Error(problem);
  }
  return tool;
}

/**
 * TOOLS_LIST 항목을 사이드바 목록 항목으로 바꾼다. 도구 코드는 import하지 않는다.
 * 확장 단계에서 실패한 것(plugin.json 오류, hostApi 비호환, 진입 파일 없음)은 error가 채워져
 * 온다. 목록에서 빼지 않고 사유와 함께 남긴다 — 조용히 사라지면 원인을 찾을 수 없다.
 *
 * @param {{pluginName, id, name, version, description, source, error?}} info
 */
export function toListEntry(info) {
  const id = info.pluginName || info.id;
  return {
    id,
    source      : info.source,
    name        : info.name || id,
    version     : info.version || '',
    description : info.description || '',
    ok          : !info.error,
    error       : info.error
  };
}
