# 분석 도구 만들기

OsciloScope의 분석 화면은 **도구(tool)** 가 그린다. 도구 하나가 플러그인 하나이고, 기본 도구를
쓸 수도 있고 직접 만들어 자기 방식대로 로그를 분석하고 그릴 수도 있다. 이 문서는 도구를 만드는
방법을 다룬다.

- 계약의 정본: [`assets/templates/osciloscope-tool.d.ts`](../assets/templates/osciloscope-tool.d.ts) (Host API 1.0.0)
- plugin.json · installed.json: [`src/tool/plugin.ts`](../src/tool/plugin.ts)
- 화면 쪽 구현의 정확한 시그니처: [api-frontend.md](./api-frontend.md)

---

## 플러그인은 어떻게 생겼나

플러그인은 폴더 하나다. `plugin.json`(실행 정보)과 진입 파일(ES 모듈)로 이루어진다.

```
<플러그인 폴더>/
├── plugin.json
└── index.js
```

```json
{
  "id": "value-range",
  "name": "값 범위",
  "version": "1.0.0",
  "description": "변수마다 최솟값과 최댓값을 보여줍니다.",
  "entry": "index.js",
  "hostApi": "^1.0.0"
}
```

| 필드 | 규칙 |
| --- | --- |
| `id` | 식별자. 소문자·숫자·하이픈. 설치 항목의 `plugin_name`, 도구의 `metadata.id`와 같아야 한다 |
| `name` | 사이드바·헤더 표시명. 한글 가능 |
| `version` | `X.Y.Z`. 설치 항목의 `version`과 같아야 한다 |
| `description` | 사이드바 부제·툴팁 (없어도 된다) |
| `entry` | 플러그인 폴더 기준 상대 경로의 `.js`/`.mjs`. 폴더 밖을 가리킬 수 없다 |
| `hostApi` | 지원하는 Host API 범위 (예: `^1.0.0`). 현재 버전과 맞지 않으면 목록에 오류로 뜨고 실행할 수 없다 |

진입 파일은 `Tool` 객체 하나를 `export default`한다.

```js
/// <reference path="./osciloscope-tool.d.ts" />

/** @type {Tool} */
export default {
  metadata: {
    id: 'value-range',          // plugin.json의 id와 같아야 한다
    name: '값 범위',
    version: '1.0.0',
    description: '변수마다 최솟값과 최댓값을 보여줍니다.'
  },

  activate(api) {
    const draw = logs => { /* api.getContainer()에 그린다 */ };
    draw(api.getLogs());
    api.onLogUpdate(draw);       // 같은 도구로 START를 다시 누르면 새 로그로 불린다
  },

  deactivate() { /* 직접 건 타이머·전역 리스너 해제 */ }
};
```

`/// <reference>` 한 줄이 타입 정의(`osciloscope-tool.d.ts`)를 연결해 자동완성과 타입 검사를 준다.
플러그인 폴더에 d.ts를 두거나 경로를 맞춰 쓴다 (기본 도구는 저장소의 `assets/templates/`를 가리킨다).
작성 예시는 [`assets/templates/tool-skeleton.js`](../assets/templates/tool-skeleton.js)에 있다.

---

## 설치해서 써 보기

지금은 원격 레지스트리가 없어서 전역 저장소에 직접 넣어 시험한다 (구현 단계 4·5에서 설치 기능이 생긴다).

1. 출력 패널의 `OsciloScope` 채널 첫 줄에서 **플러그인 저장소 경로**를 확인한다
   (`<globalStorageUri>/osciloscope`).
2. `<저장소>/plugins/<id>/<version>/`에 `plugin.json`과 진입 파일을 둔다.
3. `<저장소>/installed.json`(배열)에 항목을 추가한다.

   ```json
   [
     { "plugin_name": "value-range", "version": "1.0.0",
       "path": "<저장소>/plugins/value-range/1.0.0" }
   ]
   ```

4. 사이드바 목록이 자동으로 갱신된다. 도구를 고르고 SOURCE에서 로그 파일을 고른 뒤 **START**.

- `path`는 저장소의 `plugins/` 안이어야 한다.
- 도구 파일을 고친 뒤 START를 다시 누르면 새 코드가 돈다 (진입 파일 수정 시각으로 판단한다).
- 기본 도구 2개는 확장이 활성화될 때 저장소로 자동 설치된다. 저장소 안의 기본 도구를 직접 고치지
  말고, 다른 `id`로 복사해서 고친다.

---

## Tool API Table

도구와 ToolHost(웹뷰)가 주고받는 것은 이 표가 전부다.

### ToolHost → Tool: `activate(api)`의 `api`

| 항목 | 설명 |
| --- | --- |
| `apiVersion` | Host API 버전 (`'1.0.0'`) |
| `getLogs()` | 현재 로그 배열. **배열과 원소를 수정하지 않는다.** 스키마는 [data-model.md](./data-model.md) |
| `onLogUpdate(cb)` | 로그 변경 구독. 반환값을 부르면 해제. `deactivate` 때 남은 구독은 ToolHost가 해제한다 |
| `getContainer()` | 도구 전용 영역. **이 안에만** DOM을 만든다 |
| `getFilePath()` | 분석 중인 로그 파일 경로 (표시용) |
| `getTheme()` | `'light'` \| `'dark'` \| `'high-contrast'` |
| `log(message)` | 출력 채널 기록 (검사 중에는 표시되지 않는다) |
| `helpers` | `varKeyOf(log)` / `groupOf(log)` / `escape(str)` |
| `widgets` | 표준 위젯 (아래) |

`helpers.varKeyOf(log)` / `helpers.groupOf(log)`를 쓰는 것을 권한다. 변수 정체성 키잉을 직접
구현하면 재귀 호출에서 어긋나기 쉽다.

### Tool → ToolHost

| 항목 | 설명 |
| --- | --- |
| `metadata` | `id` / `name` / `version` / `description`. plugin.json과 같은 값 |
| `activate(api)` | 시작. `getLogs()`로 읽고 `getContainer()`에 그린다 |
| `deactivate()` | 종료. 직접 건 타이머·전역 리스너·observer를 해제한다. 컨테이너 비우기와 구독 해제는 ToolHost가 한다 |

### 생명주기와 START 재실행

```
import → activate(api) ─┬─ onLogUpdate 콜백 (같은 도구로 START 재실행)
                        └─ deactivate()  (다른 도구로 바꿈 · 파일 수정 · 패널 닫힘)
```

| 같은 도구로 START를 다시 누르면 | 동작 |
| --- | --- |
| 진입 파일이 그대로고 `onLogUpdate`를 구독함 | `activate`를 다시 부르지 않고 구독 콜백만 새 로그로 부른다 |
| 진입 파일이 그대로고 구독 안 함 | 같은 모듈로 `deactivate` → `activate` |
| 진입 파일이 바뀜 | 이전 실행을 `deactivate`하고 새로 import해서 `activate` |

**도구 객체는 실행마다 재사용된다**(`activate` → `deactivate` → `activate`). 상태는 `activate` 안의
지역 변수에 두거나, `deactivate`에서 모두 비운다. 객체에 남긴 상태는 다음 실행으로 샌다.

---

## 화면 격리 (Shadow DOM)

`getContainer()`는 ToolHost가 만든 **shadow root(open) 안의 div**다.

- 바깥 페이지 스타일이 들어오지 않고, 도구가 넣은 `<style>`도 바깥으로 새지 않는다.
  **`<style>` 태그를 써도 된다** — 다른 도구나 헤더와 섞이지 않는다.
- `document.getElementById`로는 컨테이너 안의 노드를 찾을 수 없다. `container.querySelector(...)`를 쓴다.
- 글꼴·글자색 같은 상속 속성과 VS Code 테마 변수(`--vscode-*`)는 그대로 들어온다.
- 표준 위젯 스타일은 ToolHost가 shadow root에 넣어 둔다. 도구가 따로 로드할 필요 없다.

---

## 표준 위젯

기존 UI를 그대로 쓰고 싶을 때를 위한 것이다. 안 써도 된다.

| 위젯 | 시그니처 | 설명 |
| --- | --- | --- |
| `layout(el)` | → `{ left, right }` | 좌측 목록 + 우측 본문 2단 골격 |
| `varList(el, groups, opts)` | → `{ setActive(varKey) }` | 그룹별 변수 목록. `opts.onSelect(varKey)` |
| `timeline(el, entry)` | → `void` | 한 변수의 변경 이력 (증감 태그 포함). `entry`가 `null`이면 빈 화면 |

```js
activate(api) {
  const { left, right } = api.widgets.layout(api.getContainer());
  api.widgets.varList(left, groups, {
    onSelect: key => api.widgets.timeline(right, index[key])
  });
}
```

위젯을 쓰려면 데이터가 아래 모양이어야 한다. **검사기가 강제하지는 않는다** — 위젯을 안 쓰는
도구는 완전히 다른 자료구조를 써도 된다.

```ts
// varList의 groups: { [그룹명]: VarEntry[] }
interface VarEntry {
  varKey  : string;
  varName : string;
  history : Array<{ step: number; value: any; event: string; line?: number | null }>;
  type?   : string;
  scope?  : string;
  callId? : number | null;
  // parentCallId, callDepth, func도 있으면 타임라인 헤더에 배지로 표시된다
}
```

- `onSelect` 콜백에서 난 예외는 ToolHost가 잡아 상태 배지와 사이드바에 알린다(화면은 그대로 둔다).
  도구가 자기 DOM에 직접 건 리스너의 예외는 잡을 수 없다.
- 위젯 API는 **실험적**이다. 마이너 버전에서 시그니처가 바뀔 수 있다.

---

## 지켜야 할 규약

이걸 어기면 유효성 검사에서 걸린다.

| 규약 | 이유 |
| --- | --- |
| `activate`·`deactivate`·`onLogUpdate` 콜백은 **동기 함수** | 비동기 도구는 아직 지원하지 않는다 |
| `getLogs()`가 준 로그를 수정하지 않는다 | 재실행과 다른 도구 실행에 영향을 준다 |
| 화면이 결정적이어야 한다 | 같은 로그로 두 번 `activate`하면 같은 DOM이 나와야 한다. `Date.now()`·`Math.random()`으로 만든 id·좌표는 걸린다 |
| `getContainer()` 밖의 DOM을 건드리지 않는다 | 헤더·다른 영역은 도구의 것이 아니다 (shadow root 직속 추가도 안 된다) |
| 모듈 최상위에서 부작용을 만들지 않는다 | 도구를 불러오는 것만으로 화면·전역이 바뀌면 안 된다 |
| `deactivate`에서 타이머·전역 리스너를 해제한다 | 다른 도구로 바꾼 뒤에도 돌면 안 된다 |

할 수 있는 것과 없는 것:

| 가능 | 불가능 |
| --- | --- |
| 그래프·차트·트리 등 임의의 시각화 | 컨테이너 밖의 DOM 조작 |
| 커스텀 인터랙션(클릭·드래그·툴팁) | 확장(Node)에 요청 보내기 |
| `<style>`·인라인 스타일 자유 구성 | 파일 읽기·쓰기, 외부 네트워크 |
| 표준 위젯 재사용 또는 완전 무시 | 외부 라이브러리(CDN) 로드 |
| 같은 플러그인 폴더의 다른 모듈 `import` | 비동기(`async`) 처리 |

> **CSP가 걸려 있다.** 인라인 스크립트와 외부 요청(`fetch` 포함)이 차단된다.

---

## 유효성 검사

도구 행의 **✓** 버튼을 누르면 검사가 돈다. 결과는 행에 아이콘으로 뜨고(✓ 통과 / ! 경고 /
✕ 실패), 상세 리포트는 출력 채널의 `OsciloScope` 채널에 나온다.

**검사에 실패(✕)한 도구는 선택할 수 없다.** 고친 뒤 다시 검사해서 통과하면 바로 풀린다.
메인 패널에서 실행하다 실패한 도구(불러오기·activate·로그 갱신 실패)도 ✕로 표시되고,
위젯 콜백·deactivate 실패는 경고(!)로 표시된다. 경고는 실행을 막지 않는다.

검사는 **도구의 소스를 읽지 않는다.** 실제 실행과 같은 ToolHost로 정해진 입력 5종을 넣고 거동만 본다.

| 픽스처 | 내용 | 노리는 것 |
| --- | --- | --- |
| `normal` | Global/Local 혼재, `init`+`updated` | 기본 동작 |
| `empty` | `[]` | 빈 입력에 예외 없이 빈 화면을 내는가 |
| `deleted` | `deleted` 이벤트 포함 | 값 없음 처리 |
| `recursive` | 같은 이름, 다른 `var_id` | 변수 정체성 키잉 |
| `legacy` | `var_id`/`call_id`가 모두 `null` | 구버전 로그 폴백 |

검사 항목 11가지 (리포트는 항상 11행):

| # | 검사 | 보는 것 |
| --- | --- | --- |
| 1 | 로드 | `import` 성공 + `default export`가 객체 |
| 2 | 형태 | `metadata`의 `id`/`name`/`version`/`description`, `activate`·`deactivate`가 함수, `metadata.id` = 플러그인 id |
| 3 | 최상위 부작용 | `import`만으로 DOM 변경·전역 추가가 없음 |
| 4 | activate 실행 | 픽스처 5종 각각에서 예외 없이 완료 |
| 5 | 동기성 | `activate`·`deactivate`·`onLogUpdate` 콜백이 `Promise`를 반환하지 않음 |
| 6 | 입력 불변 | `activate`·갱신 콜백 후 `getLogs()`가 준 로그가 그대로 |
| 7 | 결정성 | 같은 로그로 `activate` → `deactivate` → `activate`를 새 컨테이너에 반복해 같은 DOM |
| 8 | 로그 갱신 | 다른 픽스처로 `onLogUpdate` 발생 → 예외 없음 (구독 안 하면 skip) |
| 9 | 영역 격리 | 컨테이너 밖(document·shadow root) 변경 없음 + 전역 추가 없음 |
| 10 | 정리 | `deactivate()` 후 타이머·전역 리스너 잔존 없음 |
| 11 | 실행 시간 | 픽스처당 3초, 전체 13초 이내 |

몇 가지 참고:

- **7번은 도구 객체를 재사용한다.** `deactivate`에서 상태를 비우지 않아 두 번째 실행 화면이
  달라지는 경우도 여기서 걸린다.
- **8번이 skip이어도 실패가 아니다.** 구독하지 않는 도구는 START 재실행 때 다시 `activate`된다.
- **11번은 실측이다.** 동기 함수는 도중에 끊을 수 없어서, 시간을 재고 초과하면 실패로 남긴다.
  진짜 무한 루프는 확장이 15초 뒤 검사 패널을 강제로 닫아 회수한다.
- plugin.json 오류나 Host API 비호환 플러그인은 검사 패널을 띄우기 전에 확장이 `로드` 실패로 끝낸다.

---

## 알아 둘 한계

- **검사를 거치지 않고 실행한 도구가 무한 루프에 빠지면 메인 패널이 멈춘다.**
  패널을 닫았다 열면 복구된다. 확장과 편집기는 영향받지 않는다.
- Shadow DOM은 화면(CSS·DOM)만 나눈다. 도구 코드는 같은 JS 실행 환경에서 돌므로 전역 접근을
  기술적으로 막지는 못한다 — 검사기의 영역 격리·부작용 항목이 이를 잡는다.
- 위젯 스타일(`<link>`)은 비동기로 로드되어, 첫 실행에 아주 짧게 스타일 없는 화면이 보일 수 있다.
- 도구를 여러 번 고쳐 저장하면 옛 모듈이 메모리에 쌓인다. 오래 편집했다면 패널을 한 번
  닫았다 여는 것이 좋다.
- 지금은 도구를 하나만 고를 수 있다. 다중 선택, 도구별 설정값, 비동기 도구는 후속 과제다.

---

## 기본 도구 읽어 보기

저장소의 `plugins/`에 있는 두 도구가 참고 구현을 겸한다. 각각 다른 길을 보여준다.

| 도구 | 보여 주는 것 |
| --- | --- |
| `change-detector` | 표준 위젯을 그대로 쓰는 쪽. `onLogUpdate`로 재실행 때 보던 변수를 유지한다. 도구를 안 골랐을 때의 기본값이기도 하다 |
| `monotonic` | 위젯을 쓰지 않고 직접 그리는 쪽. 조건 필터링 + 그룹 재구성 + 인라인 SVG 스파크라인 |
