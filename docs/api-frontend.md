# API 명세: Frontend (Webview)

`osciloscope/`의 Webview UI 공개 API. **ES 모듈**이며, `tool-host/`는 메인 패널·검사 패널이 함께 쓴다
(사이드바는 `ToolLoader.toListEntry`만 쓴다).

관련 문서: [frontend.md](./frontend.md)(구성) · [message-protocol.md](./message-protocol.md)(통신) ·
[plugin-tools.md](./plugin-tools.md)(도구 작성). 시그니처는 JS라 정적 타입이 없고, `_` 접두 멤버는 내부용이다.

## `js/constants.js`

```js
export const CommandTypes = Object.freeze({ /* 16종 */ });
export const ToolErrorPhase = Object.freeze({
  LOAD: 'load', ACTIVATE: 'activate', UPDATE: 'update', CALLBACK: 'callback', DEACTIVATE: 'deactivate'
});
export const HOST_API_VERSION = '1.0.0';
```

`src/ApiTable.ts`(프로토콜)·`src/tool/plugin.ts`(Host API 버전)가 정본이고, `constants.js`는 거기서
자동 생성된다(수동 미러 금지). 두 프론트는 `ApiTable.js`를 통해 커맨드를 쓴다.
전체 목록은 [message-protocol.md](./message-protocol.md).

## `tool-host/ToolHost.js`

Tool API Table(Host API)의 구현. 도구에 넘길 `ToolHostApi`를 만들고 생명주기를 돌린다. 계약의 정본은
[`assets/templates/osciloscope-tool.d.ts`](../assets/templates/osciloscope-tool.d.ts). 검사기도 같은
`ToolSession`을 쓴다 — 검사와 실제 실행이 다른 경로를 타면 "검사는 통과했는데 실행하면 깨진다"가 생긴다.

| export | 시그니처 | 설명 |
| --- | --- | --- |
| `HOST_API_VERSION` | `string` | `constants.js`에서 다시 내보낸다. `api.apiVersion` 값 |
| `WIDGETS_CSS_URL` | `string` | shadow root마다 `<link>`로 넣는 위젯 스타일 (`widgets/widgets.css`) |
| `varKeyOf` | `(log): string` | `var_id` 있으면 `name@var_id`, 없으면 `name` (구버전 폴백) |
| `groupOf` | `(log): 'Global'\|'Local'` | `domain === 'GLOBAL'`이면 Global |
| `escape` | `(str): string` | HTML 특수문자 이스케이프. 도구가 `innerHTML`을 쓸 때용 |
| `detectTheme` | `(): 'light'\|'dark'\|'high-contrast'` | `body`의 `vscode-*` 클래스로 판별, 없으면 `dark` |
| `shapeError` | `(tool, expectedId?): string\|null` | Tool 인터페이스대로 생겼는지(`metadata` 4필드, `activate`·`deactivate`, id 일치) |
| `isThenable` | `(value): boolean` | 반환값이 `Promise`인지 |
| `ToolContractError` | `class extends Error` | 계약 위반(Promise 반환). 일반 예외와 구분해 검사기가 '동기성'으로 기록 |

### `class ToolSession`

```js
const session = new ToolSession(tool, { filePath, logs, log, onCallbackError });
session.mount(parentEl);     // shadow host(div.osc-tool-host) + shadowRoot(open) + <link> + div.osc-tool-root
session.activate();          // tool.activate(api)
session.update(newLogs, filePath?);   // onLogUpdate 구독자 호출
session.deactivate();        // tool.deactivate() + 구독 해제 + shadow host 제거
```

| 멤버 | 설명 |
| --- | --- |
| `metadata` | `tool.metadata` (없으면 `null`) |
| `container` / `shadowRoot` / `hostElement` | `getContainer()` 노드, shadow root, document에 붙은 host. 검사기가 관찰에 쓴다 |
| `hasSubscribers` | `onLogUpdate` 구독자가 있는지 — START 재실행 규칙에서 갱신/재활성화를 가른다 |
| `isActive` | activate 이후 deactivate 전인지 |
| `mount(parentEl)` | 한 번만. host 크기(`display:block;height:100%`)는 인라인으로 준다 — 검사 패널은 `layout.css`가 없다 |
| `activate()` | 도구 예외는 그대로 던지고, Promise 반환은 `ToolContractError` |
| `update(logs, filePath?)` | 구독자를 등록 순서대로 부르고 처음 실패에서 던진다. 비활성 세션이면 무시 |
| `deactivate()` | 여러 번 불러도 안전. 도구가 던져도 구독 해제·host 제거를 끝낸 뒤 다시 던진다 |

- mount와 activate를 나눈 이유: 검사기가 "우리가 만든 DOM"(host·`<link>`)과 "도구가 만든 DOM"을
  구분하려면 shadow root를 만든 뒤, 도구를 부르기 전에 관찰을 시작해야 한다.
- 위젯 `varList`의 `onSelect`는 ToolHost가 감싼다. 클릭 핸들러 안의 예외·Promise 반환은 우리 스택을
  거치지 않으므로 `onCallbackError(err)`로 보고한다. 종료된 세션의 잔여 클릭은 무시한다.
- `onLogUpdate`는 deactivate 후에는 구독을 받지 않는다(no-op 해제 함수 반환).
- 동기성을 검사기뿐 아니라 **실행 시점에도** 막는다.

## `tool-host/ToolLoader.js`

| export | 시그니처 | 설명 |
| --- | --- | --- |
| `importTool` | `(uri, version): Promise<any>` | `withVersion`으로 캐시를 무효화한 뒤 `import`. `default`를 반환 |
| `withVersion` | `(uri, version): string` | `?v=` 또는 `&v=`를 붙인다. URI에 이미 쿼리가 있는 경우를 처리 |
| `loadToolForRun` | `(uri, mtime, expectedId): Promise<tool>` | 실행용. **실패하면 던진다** (`shapeError` 포함) |
| `toListEntry` | `(info): Entry` | `TOOLS_LIST` 항목 → 사이드바 목록 항목. **도구를 import하지 않는다** |

`Entry`는 `{ id, source, name, version, description, ok, error? }`다(`id`는 `pluginName`).
`ok`가 false면 사이드바에서 선택할 수 없다. 경로는 웹뷰가 계산하지 않고 `REQUEST_TOOL_PATH`로 받는다.

## `tool-host/widgets/`

| 위젯 | 시그니처 | 설명 |
| --- | --- | --- |
| `layout(el)` | → `{ left, right }` | `el`을 비우고 2단 골격 생성 |
| `varList(el, groups, opts?)` | → `{ setActive(varKey) }` | 그룹별 목록. `opts.onSelect(varKey)`. 빈 groups면 "데이터 없음" |
| `timeline(el, entry)` | → `void` | 헤더(이름·스코프·메타 배지·횟수) + 이력 행. `entry`가 없으면 빈 화면 |

셋 다 컨테이너를 비우고 새로 그리므로 같은 `el`에 반복 호출해도 결과가 같다(결정성).
마크업 최상위에 `.osc-widget`이 붙는다. 스타일은 `widgets/widgets.css` 하나에 있고, 도구의 shadow root
안에서만 적용된다(전역 리셋 `* { box-sizing; margin; padding }`도 이 파일 맨 위에 다시 둔다).

`timeline`의 변화 태그 계산 순서:

| 조건 | 태그 |
| --- | --- |
| `event === 'deleted'` | `deleted` |
| `idx === 0` 또는 `event === 'init'` | `init` |
| 양쪽 `parseFloat` 가능 | 증감 delta — `+n` / `n`(음수) / `±0` |
| 그 외, 문자열이 같으면 | `—` |
| 그 외, 다르면 | `changed` |

값 표시는 `null`/`undefined`가 `—`, 객체·배열은 `JSON.stringify`, 60자 초과는 말줄임이다.

## `tool-host/ToolValidator.js`

```js
export async function runValidation({ toolId, toolUri }): Promise<ValidationReport>
```

검사 패널이 `RUN_VALIDATION`을 받았을 때 호출한다. 11항목의 내용은
[plugin-tools.md](./plugin-tools.md#유효성-검사)에, 리포트 형식은 [message-protocol.md](./message-protocol.md)에 있다.

동작 요약:

- 실제 실행과 같은 `ToolSession`으로 mount → activate → (구독 시) update → deactivate를 픽스처마다 돌린다.
  로그 갱신에는 다음 픽스처를 넣는다.
- 픽스처 5종을 정해진 순서로 주입하고, **항목별로 가장 나쁜 결과 하나만** 남긴다.
- 리포트는 **항상 11행**이다. 형태 검사 실패로 조기 종료해도 나머지는 `skip`으로 채운다.
- `ok`는 `fail`이 하나도 없을 때 true다. `warn`만 있으면 true.
- 입력 불변: 도구에는 픽스처 복제본을 넘기고, 넘기지 않은 원본과 대조한다.
- 영역 격리: `MutationObserver` **2개** — ① `document` 전체(잡히는 변경은 모두 위반) ② shadow root
  (컨테이너 하위만 허용). document 관찰로는 shadow 안쪽이 보이지 않아 ②가 없으면 항상 통과한다.
  레코드는 비동기로 오므로, 컨테이너 안에 붙은 적 있는 노드를 기억해 조상 사슬로 판정한다
  (도구가 다시 그리며 떼어 낸 노드를 "밖"으로 오판하지 않게).
- 전역 추가는 `Object.keys(window)` 스냅샷, 정리는 `setTimeout`/`setInterval`/`window`·`document`
  리스너 래핑으로 본다. 전역 스냅샷은 **계측을 건 뒤에** 뜬다.
- 결정성: 같은 로그로 새 세션을 두 번 activate → deactivate해 컨테이너 `innerHTML`을 비교한다.
  도구 객체를 재사용하므로 deactivate에서 상태를 안 비운 경우도 잡힌다.
- 스테이지는 화면 밖(`position:absolute; left:-99999px`, 800×600)에 붙인다.
- 전체 예산은 13초다. 확장의 15초 타임아웃보다 먼저 리포트를 돌려주기 위해서다.

> **실행 시간(11번)은 실측 판정이다.** 동기 함수는 도중에 끊을 수 없어 시간을 재고 초과하면
> 실패로 남긴다. 진짜 무한 루프는 확장이 검사 패널을 `dispose`해서 회수한다.

## `js/VisualizerApp.js`

| 멤버 | 시그니처 | 설명 |
| --- | --- | --- |
| `constructor` | `()` | `acquireVsCodeApi()`를 잡고 전역에서 삭제 |
| `init` | `(): void` | 수신 라우팅 등록(`LOG_FILE_LOADED`·`UPDATE_ALL_DATA`·`TOOL_PATH`) → 배지 "로드 중" → `UI_READY` |
| `_run` *(private)* | `(payload): Promise<void>` | `pluginName`으로 경로 요청 → START 재실행 규칙(아래) → activate. 순번(`_runSeq`)이 어긋나면 중단 |
| `_requestPath` *(private)* | `(pluginName): Promise<{uri, mtime}>` | `REQUEST_TOOL_PATH` 송신, 같은 이름의 `TOOL_PATH`로 해결. `error`면 거부 |
| `_fail` *(private)* | `(pluginName, phase, err): void` | 배지·안내 화면 갱신 + `TOOL_ERROR` 송신 |
| `_reportCallbackError` *(private)* | `(pluginName, err): void` | 위젯 콜백 실패. 화면은 두고 배지 "콜백 오류" + `TOOL_ERROR(callback)` |
| `_setToolName` *(private)* | `(metadata): void` | 헤더에 `이름 v버전` |

START 재실행 규칙:

| 조건 | 동작 |
| --- | --- |
| 실행 중인 도구와 플러그인·`uri`·`mtime`이 모두 같고 구독자 있음 | 다시 import·activate하지 않고 `session.update(rawLogs, filePath)` |
| 위와 같지만 구독자 없음 | 같은 모듈로 deactivate → activate |
| 플러그인·`uri`가 다르거나 `mtime`이 다름 | 이전 세션 deactivate → `import(uri?v=mtime)` → activate |

## 사이드바 뷰 (`sidebar-view/js/main.js`)

모듈 최상위에서 `acquireVsCodeApi()`를 잡아 전역에서 지운 뒤 배선한다. 클래스 없이 함수와
`state` 객체로 구성된다. **도구 코드를 import하지 않는다** — 목록 정보는 `TOOLS_LIST`에 다 들어 있다.

| 상태 | 용도 |
| --- | --- |
| `hasLogFile` | START 활성화 여부 |
| `selectedId` | 선택된 도구 ID. 목록 갱신 후 사라졌거나 깨졌으면 해제 |
| `tools` | `toListEntry` 결과 |
| `checks` | `toolId → 'pass'\|'warn'\|'fail'\|'running'` |
| `reasons` | `toolId → 메인 패널 실행 오류 메시지` (`TOOL_ERROR`) |

> `VALIDATION_RESULT`의 `ok`가 true여도 `checks`에 `warn`이 있으면 **warn 아이콘**으로 표시한다.

### 검사 실패 도구 차단 (하드 게이트)

검사에서 `fail`이 난 도구는 로드에 실패한 도구와 같이 취급한다 — 선택 불가, 사유 표시,
이미 선택돼 있었다면 해제. `TOOL_ERROR`로 실행 중 터진 도구도 같다 — 단, `callback`·`deactivate`
단계 실패는 화면이 이미 떴거나 정리 단계라 경고(!)로만 표시하고 막지 않는다. 검사가 결과 아이콘만
그리고 실행을 막지 않으면 `fail`을 보고도 그대로 렌더할 수 있어 검사를 신뢰할 수 없게 된다.

검사 버튼은 남겨 둔다. 고친 뒤 다시 검사해서 통과하면 바로 복구된다.

> **미검사(아이콘 없음) 상태는 막지 않는다.** 검사 결과가 세션 메모리(`state.checks`)에만
> 있어서, 사이드바를 접었다 펴면 전부 미검사로 돌아가 START가 잠긴다. 기본 도구도 처음에는
> 미검사라 첫 실행 자체가 불가능해진다. 확장 쪽에 `mtime`과 함께 결과를 영속화한 뒤에
> 게이트를 넓히는 것이 맞다.
