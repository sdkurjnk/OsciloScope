/// <reference path="./osciloscope-tool.d.ts" />

// 분석 도구 플러그인 작성 예시 (Host API 1.0.0).
// 플러그인 폴더에 plugin.json과 함께 진입 파일(index.js)로 두고, {{TOOL_ID}}를 플러그인 id로 바꾸세요.
// 완성된 예시는 기본 도구를 참고하세요: plugins/change-detector, plugins/monotonic

/** @type {Tool} */
export default {
  metadata: {
    id: '{{TOOL_ID}}',          // plugin.json의 id와 같아야 합니다
    name: '{{TOOL_ID}}',        // 사이드바·헤더 표시명 — 한글 가능
    version: '1.0.0',           // plugin.json의 version과 같아야 합니다
    description: ''
  },

  /**
   * 도구를 시작합니다. api.getLogs()로 로그를 읽고 api.getContainer()에 그리세요.
   * 컨테이너 밖의 DOM은 건드리지 마세요(검사에서 실패합니다).
   *
   * 도구 객체는 실행마다 재사용되므로 상태는 여기 지역 변수에 두세요.
   *
   * @param {ToolHostApi} api
   */
  activate(api) {
    const draw = logs => {
      const model = analyze(logs, api.helpers);

      // 표준 위젯으로 기본 화면을 그립니다. 직접 그리려면 이 아래를 지우고
      // api.getContainer()에 원하는 DOM을 만들면 됩니다.
      const { left, right } = api.widgets.layout(api.getContainer());
      api.widgets.varList(left, model.groups, {
        onSelect: key => api.widgets.timeline(right, model.index[key])
      });
      api.widgets.timeline(right, null);
    };

    draw(api.getLogs());

    // 같은 도구로 START를 다시 누르면 새 로그로 불립니다. 구독 해제는 ToolHost가 합니다.
    api.onLogUpdate(draw);
  },

  /** 직접 등록한 타이머·전역 리스너가 있다면 여기서 정리하세요. 없으면 비워 둡니다. */
  deactivate() {}
};

/**
 * 로그를 분석해 그리기에 필요한 자료를 만듭니다. 형식은 자유입니다.
 * 로그 배열과 원소는 수정하지 마세요.
 *
 * @param {readonly RawLog[]} logs
 * @param {ToolHelpers} helpers
 */
function analyze(logs, helpers) {
  const groups = {};   // 그룹명 → 항목 배열
  const index  = {};   // varKey → 항목

  for (const log of logs) {
    const varKey = helpers.varKeyOf(log);   // "name@var_id"
    const group  = helpers.groupOf(log);    // 'Global' | 'Local'

    if (!index[varKey]) {
      index[varKey] = {
        varKey,
        varName : log.name,
        type    : typeof log.data,
        scope   : group,
        history : []
      };
      (groups[group] = groups[group] || []).push(index[varKey]);
    }

    index[varKey].history.push({
      step  : index[varKey].history.length + 1,
      line  : log.line,
      value : log.event === 'deleted' ? null : log.data,
      event : log.event
    });
  }

  return { groups, index };
}
