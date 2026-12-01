import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    HOST_API_VERSION,
    entryPathError,
    isHostApiCompatible,
    parseInstalled,
    pathInsidePlugins,
    validateManifest
} from '../tool/plugin';
import { ToolRegistry, ToolRegistryOptions } from '../tool/ToolRegistry';
import { CommandTypes, OsciloScopeMessage } from '../ApiTable';
import { webviewResourceRoots } from '../WebviewSupport';

// out/test/*.test.js → 저장소 루트 (번들 기본 도구 plugins/가 있는 곳)
const EXTENSION_ROOT = path.resolve(__dirname, '..', '..');

const silentOutput = { appendLine: () => {} } as unknown as vscode.OutputChannel;

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: 'sample', name: '샘플', version: '1.0.0', description: '',
        entry: 'index.js', hostApi: '^1.0.0', ...overrides
    };
}

suite('plugin.json 검증', () => {
    const expected = { id: 'sample', version: '1.0.0' };

    test('정상 manifest는 통과한다', () => {
        const result = validateManifest(manifest(), expected);
        assert.strictEqual(result.error, undefined);
        assert.strictEqual(result.manifest?.name, '샘플');
    });

    test('description이 없으면 빈 문자열로 채운다', () => {
        const raw = manifest();
        delete raw.description;
        assert.strictEqual(validateManifest(raw, expected).manifest?.description, '');
    });

    test('필수 필드가 없으면 실패한다', () => {
        for (const field of ['id', 'name', 'version', 'entry', 'hostApi']) {
            const raw = manifest();
            delete raw[field];
            assert.match(validateManifest(raw, expected).error ?? '', new RegExp(field), field);
        }
    });

    test('설치 위치와 id·version이 다르면 실패한다', () => {
        assert.ok(validateManifest(manifest({ id: 'other' }), expected).error);
        assert.ok(validateManifest(manifest({ version: '1.0.1' }), expected).error);
    });

    test('hostApi가 현재 Host API와 호환되지 않으면 실패한다', () => {
        assert.match(validateManifest(manifest({ hostApi: '^2.0.0' }), expected).error ?? '', /호환되지 않습니다/);
        assert.match(validateManifest(manifest({ hostApi: 'not-a-range' }), expected).error ?? '', /버전 범위/);
    });

    test('entry는 폴더 안의 ES 모듈 상대 경로여야 한다', () => {
        assert.strictEqual(entryPathError('index.js'), null);
        assert.strictEqual(entryPathError('dist/main.mjs'), null);
        assert.ok(entryPathError('../other/index.js'));
        assert.ok(entryPathError('a/../../x.js'));
        assert.ok(entryPathError('/abs/index.js'));
        assert.ok(entryPathError('C:\\abs\\index.js'));
        assert.ok(entryPathError('https://example.com/x.js'));
        assert.ok(entryPathError('index.ts'));
    });
});

suite('Host API 호환성 (semver)', () => {
    test(`현재 버전 ${HOST_API_VERSION} 기준 판정`, () => {
        assert.ok(isHostApiCompatible('^1.0.0'));
        assert.ok(isHostApiCompatible('~1.0.0'));
        assert.ok(isHostApiCompatible('>=1.0.0'));
        assert.ok(isHostApiCompatible('1.x'));
        assert.ok(!isHostApiCompatible('^2.0.0'));
        assert.ok(!isHostApiCompatible('^1.1.0'));
        assert.ok(!isHostApiCompatible('garbage'));
    });
});

suite('installed.json 파싱', () => {
    test('잘못된 항목만 빼고 나머지는 유지한다', () => {
        const abs = path.resolve('some', 'where');
        const { entries, problems } = parseInstalled([
            { plugin_name: 'good',       version: '1.0.0', path: abs },
            { plugin_name: 'Bad_Id',     version: '1.0.0', path: abs },
            { plugin_name: 'no-version', path: abs },
            { plugin_name: 'no-path',    version: '1.0.0' },
            { plugin_name: 'relative',   version: '1.0.0', path: 'plugins/relative' },
            { plugin_name: 'good',       version: '2.0.0', path: abs },
            null
        ]);
        assert.deepStrictEqual(entries, [{ plugin_name: 'good', version: '1.0.0', path: abs }]);
        assert.strictEqual(problems.length, 6);
    });

    test('빈 목록은 문제가 없다', () => {
        assert.deepStrictEqual(parseInstalled([]), { entries: [], problems: [] });
    });

    test('목록이 아니면(옛 형식 포함) 빈 목록 + 경고다', () => {
        for (const raw of [null, {}, { 'change-detector': { version: '1.0.0', enabled: true } }]) {
            const { entries, problems } = parseInstalled(raw);
            assert.deepStrictEqual(entries, []);
            assert.strictEqual(problems.length, 1);
        }
    });
});

suite('설치 경로 범위', () => {
    test('plugins/ 하위만 허용한다', () => {
        const root = path.resolve('store', 'plugins');
        assert.deepStrictEqual(pathInsidePlugins(root, path.join(root, 'a', '1.0.0')), ['a', '1.0.0']);
        assert.strictEqual(pathInsidePlugins(root, root), null);
        assert.strictEqual(pathInsidePlugins(root, path.resolve(root, '..')), null);
        assert.strictEqual(pathInsidePlugins(root, path.resolve(root, '..', 'plugins-other', 'a')), null);
        assert.strictEqual(pathInsidePlugins(root, `${root}${path.sep}a${path.sep}..${path.sep}..${path.sep}x`), null);
    });
});

suite('ToolRegistry (전역 저장소)', () => {
    let storageDir: string;
    let registry: ToolRegistry;

    const storage   = () => vscode.Uri.file(storageDir);
    const storeDir  = () => path.join(storageDir, 'osciloscope');
    const pluginDir = (id: string, version = '1.0.0') => path.join(storeDir(), 'plugins', id, version);
    const installed = () => path.join(storeDir(), 'installed.json');
    const readInstalledFile = (): any[] => JSON.parse(fs.readFileSync(installed(), 'utf-8'));
    const writeInstalledFile = (value: unknown) => fs.writeFileSync(installed(), JSON.stringify(value));
    const entryOf = (id: string) => readInstalledFile().find(entry => entry.plugin_name === id);
    const samePath = (a: string, b: string) => assert.strictEqual(path.relative(a, b), '', `${a} ≠ ${b}`);

    function newRegistry(extensionRoot = EXTENSION_ROOT, options?: ToolRegistryOptions): ToolRegistry {
        registry?.dispose();
        registry = new ToolRegistry(vscode.Uri.file(extensionRoot), storage(), silentOutput, options);
        return registry;
    }

    /** 수동 설치를 흉내 낸다: 폴더에 파일을 두고 installed.json에 등록 */
    function installManual(id: string, files: Record<string, string>, dir = pluginDir(id)) {
        fs.mkdirSync(dir, { recursive: true });
        for (const [name, content] of Object.entries(files)) {
            fs.writeFileSync(path.join(dir, name), content);
        }
        writeInstalledFile([...readInstalledFile(), { plugin_name: id, version: '1.0.0', path: dir }]);
    }

    /** installed.json의 한 항목을 고친다 */
    function patchInstalled(id: string, patch: Record<string, unknown>) {
        writeInstalledFile(readInstalledFile().map(e => e.plugin_name === id ? { ...e, ...patch } : e));
    }

    /** 번들 기본 도구를 흉내 낸 확장 폴더 (storageDir 옆에 만들고 teardown에서 지운다) */
    function fakeExtension(plugins: Record<string, string>): string {
        const root = `${storageDir}-ext`;
        fs.rmSync(root, { recursive: true, force: true });
        for (const [id, version] of Object.entries(plugins)) {
            const dir = path.join(root, 'plugins', id);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest({ id, version })));
            fs.writeFileSync(path.join(dir, 'index.js'), `// ${version}`);
        }
        return root;
    }

    /** asWebviewUri 결과로 어느 웹뷰 기준인지 구분할 수 있는 가짜 웹뷰 */
    function fakeWebview(name: string) {
        const sent: OsciloScopeMessage[] = [];
        const webview = {
            asWebviewUri: (uri: vscode.Uri) => uri.with({ scheme: name }),
            postMessage: (message: OsciloScopeMessage) => { sent.push(message); return Promise.resolve(true); }
        } as unknown as vscode.Webview;
        return { webview, sent };
    }

    setup(async () => {
        storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'osc-registry-'));
        // globalStorageUri는 처음엔 존재하지 않는다 — 그 상황을 재현한다.
        fs.rmSync(storageDir, { recursive: true, force: true });
        await newRegistry().initialize();
    });

    teardown(() => {
        registry.dispose();
        fs.rmSync(storageDir, { recursive: true, force: true });
        fs.rmSync(`${storageDir}-ext`, { recursive: true, force: true });
    });

    test('처음 설치: plugins/ 생성 + 기본 도구 2개 시드', async () => {
        assert.deepStrictEqual(fs.readdirSync(storageDir), ['osciloscope']);
        assert.ok(fs.existsSync(path.join(pluginDir('change-detector'), 'plugin.json')));
        assert.ok(fs.existsSync(path.join(pluginDir('monotonic'), 'index.js')));

        const list = readInstalledFile();
        assert.deepStrictEqual(list.map(e => Object.keys(e)), [
            ['plugin_name', 'version', 'path'],
            ['plugin_name', 'version', 'path']
        ]);
        for (const id of ['change-detector', 'monotonic']) {
            assert.strictEqual(entryOf(id).version, '1.0.0');
            assert.ok(path.isAbsolute(entryOf(id).path));
            samePath(entryOf(id).path, pluginDir(id));
        }

        const tools = await registry.listTools();
        assert.deepStrictEqual(tools.map(t => [t.id, t.source, t.error]), [
            ['change-detector', 'builtin', undefined],
            ['monotonic', 'builtin', undefined]
        ]);
        assert.strictEqual(tools[0].name, '변수 변화 감지');
        assert.ok(tools[0].fileUri);
    });

    test('수동 설치한 플러그인이 목록에 나타난다', async () => {
        installManual('sample', {
            'plugin.json': JSON.stringify(manifest()),
            'index.js'   : 'export default {};'
        });
        const sample = await registry.find('sample');
        assert.ok(sample);
        assert.strictEqual(sample.source, 'user');
        assert.strictEqual(sample.error, undefined);
        assert.strictEqual(sample.hostApi, '^1.0.0');
        assert.ok(sample.fileUri?.fsPath.endsWith(path.join('sample', '1.0.0', 'index.js')));
    });

    test('위치는 installed.json의 path로 찾는다 (이름·버전으로 계산하지 않는다)', async () => {
        installManual('sample', {
            'plugin.json': JSON.stringify(manifest()),
            'index.js'   : 'export default {};'
        }, path.join(storeDir(), 'plugins', 'custom-folder'));
        const sample = await registry.find('sample');
        assert.strictEqual(sample?.error, undefined);
        assert.ok(sample?.fileUri?.fsPath.endsWith(path.join('custom-folder', 'index.js')));
    });

    test('path가 저장소 밖이면 error다', async () => {
        installManual('sample', {
            'plugin.json': JSON.stringify(manifest()),
            'index.js'   : 'export default {};'
        }, `${storageDir}-ext`);
        const sample = await registry.find('sample');
        assert.match(sample?.error ?? '', /저장소 밖/);
        assert.strictEqual(sample?.fileUri, undefined);
    });

    test('문제가 있는 플러그인은 error를 달고 나머지는 정상이다', async () => {
        installManual('incompatible', {
            'plugin.json': JSON.stringify(manifest({ id: 'incompatible', hostApi: '^2.0.0' })),
            'index.js'   : ''
        });
        installManual('no-entry', {
            'plugin.json': JSON.stringify(manifest({ id: 'no-entry' }))
        });
        installManual('no-manifest', { 'index.js': '' });
        installManual('bad-json', { 'plugin.json': '{ not json', 'index.js': '' });

        const tools = await registry.listTools();
        const byId = Object.fromEntries(tools.map(t => [t.id, t]));

        assert.match(byId['incompatible'].error ?? '', /호환되지 않습니다/);
        assert.match(byId['no-entry'].error ?? '', /진입 파일이 없습니다/);
        assert.match(byId['no-manifest'].error ?? '', /plugin\.json을 찾을 수 없습니다/);
        assert.match(byId['bad-json'].error ?? '', /plugin\.json을 읽지 못했습니다/);
        assert.strictEqual(byId['change-detector'].error, undefined);
        assert.strictEqual(byId['monotonic'].error, undefined);
    });

    test('번들 버전이 더 높으면 기존 버전 폴더를 지우고 교체한다', async () => {
        await newRegistry(fakeExtension({ 'change-detector': '1.1.0' })).initialize();

        assert.ok(!fs.existsSync(pluginDir('change-detector', '1.0.0')));
        assert.deepStrictEqual(fs.readdirSync(path.dirname(pluginDir('change-detector'))), ['1.1.0']);
        assert.strictEqual(entryOf('change-detector').version, '1.1.0');
        samePath(entryOf('change-detector').path, pluginDir('change-detector', '1.1.0'));
        assert.strictEqual((await registry.find('change-detector'))?.error, undefined);
        assert.ok(fs.existsSync(pluginDir('monotonic')), '다른 플러그인은 그대로');
    });

    test('교체할 때 예상 위치가 아닌 path는 지우지 않는다', async () => {
        const outside = fakeExtension({ 'change-detector': '1.1.0' });
        for (const dangerous of [outside, path.join(storeDir(), 'plugins', 'monotonic'), pluginDir('monotonic')]) {
            patchInstalled('change-detector', { version: '1.0.0', path: dangerous });
            await newRegistry(outside).initialize();
            assert.ok(fs.existsSync(dangerous), dangerous);
            assert.strictEqual(entryOf('change-detector').version, '1.1.0');
        }
        assert.ok(fs.existsSync(path.join(pluginDir('monotonic'), 'index.js')));
    });

    test('설치된 버전이 더 높으면 건드리지 않는다', async () => {
        await newRegistry(fakeExtension({ 'change-detector': '0.9.0' })).initialize();
        assert.strictEqual(entryOf('change-detector').version, '1.0.0');
        assert.ok(fs.existsSync(pluginDir('change-detector')));
        assert.ok(!fs.existsSync(pluginDir('change-detector', '0.9.0')));
    });

    test('등록된 폴더가 사라졌거나 저장소 밖이면 다시 설치하고 path를 바로잡는다', async () => {
        fs.rmSync(pluginDir('change-detector'), { recursive: true });
        patchInstalled('monotonic', { path: path.resolve(storageDir, '..', 'moved', 'monotonic') });

        await newRegistry().initialize();
        for (const id of ['change-detector', 'monotonic']) {
            samePath(entryOf(id).path, pluginDir(id));
            assert.strictEqual((await registry.find(id))?.error, undefined);
        }
    });

    test('기본 도구 하나의 설치가 실패해도 나머지는 등록된다', async () => {
        // plugins/aaa 자리에 파일을 두면 폴더를 만들 수 없어 설치가 실패한다.
        fs.writeFileSync(path.join(storeDir(), 'plugins', 'aaa'), '');
        await newRegistry(fakeExtension({ 'aaa': '1.0.0', 'zzz': '1.0.0' })).initialize();
        assert.strictEqual(entryOf('aaa'), undefined);
        assert.strictEqual(entryOf('zzz').version, '1.0.0');
    });

    test('refreshBundled면 같은 버전도 다시 복사한다', async () => {
        const entry = path.join(pluginDir('monotonic'), 'index.js');
        const original = fs.readFileSync(entry, 'utf-8');

        fs.writeFileSync(entry, '// edited');
        await newRegistry().initialize();
        assert.strictEqual(fs.readFileSync(entry, 'utf-8'), '// edited');

        await newRegistry(EXTENSION_ROOT, { refreshBundled: true }).initialize();
        assert.strictEqual(fs.readFileSync(entry, 'utf-8'), original);
    });

    test('installed.json이 깨졌거나 옛 형식이면 빈 목록이고 파일을 덮어쓰지 않는다', async () => {
        for (const text of ['{ broken', '{"change-detector":{"version":"1.0.0","enabled":true}}']) {
            fs.writeFileSync(installed(), text);
            await newRegistry(fakeExtension({ 'change-detector': '1.1.0' })).initialize();
            assert.strictEqual(fs.readFileSync(installed(), 'utf-8'), text);
            assert.deepStrictEqual(await registry.listTools(), []);
            assert.ok(fs.existsSync(pluginDir('change-detector')), '등록을 저장할 수 없으면 교체도 하지 않는다');
        }
    });

    test('경로 요청: 요청한 웹뷰 기준 URI를 그 웹뷰에만 응답한다', async () => {
        const a = fakeWebview('webview-a');
        const b = fakeWebview('webview-b');
        await registry.answerToolPath(a.webview, { pluginName: 'monotonic' });
        assert.strictEqual(b.sent.length, 0);
        await registry.answerToolPath(b.webview, { pluginName: 'monotonic' });

        for (const [view, scheme] of [[a, 'webview-a'], [b, 'webview-b']] as const) {
            assert.strictEqual(view.sent.length, 1);
            assert.strictEqual(view.sent[0].command, CommandTypes.TOOL_PATH);
            const payload = view.sent[0].payload as any;
            assert.strictEqual(payload.pluginName, 'monotonic');
            assert.strictEqual(payload.error, undefined);
            assert.ok(payload.uri.startsWith(`${scheme}:`), payload.uri);
            assert.ok(payload.uri.endsWith('/osciloscope/plugins/monotonic/1.0.0/index.js'), payload.uri);
            assert.strictEqual(payload.mtime, (await registry.find('monotonic'))!.mtime);
        }
    });

    test('경로 요청: 응답 URI는 웹뷰 리소스 범위 안이다', async () => {
        const { webview } = fakeWebview('file');
        const { uri } = await registry.resolveToolPath(webview, 'monotonic');
        const root = webviewResourceRoots(vscode.Uri.file(EXTENSION_ROOT), storage())[1];
        assert.ok(uri?.startsWith(`${root.toString()}/`), uri);
    });

    test('경로 요청: 없는 이름·문제 있는 플러그인·빈 요청은 error로 응답한다', async () => {
        installManual('no-entry', { 'plugin.json': JSON.stringify(manifest({ id: 'no-entry' })) });
        const { webview, sent } = fakeWebview('webview-a');
        await registry.answerToolPath(webview, { pluginName: 'missing' });
        await registry.answerToolPath(webview, { pluginName: 'no-entry' });
        await registry.answerToolPath(webview, undefined as any);

        const payloads = sent.map(message => message.payload as any);
        assert.match(payloads[0].error, /설치되지 않은/);
        assert.match(payloads[1].error, /진입 파일이 없습니다/);
        assert.match(payloads[2].error, /설치되지 않은/);
        assert.ok(payloads.every(payload => payload.uri === undefined));
    });

    test('목록은 pluginName과 현재 FE가 쓰는 필드를 함께 준다', async () => {
        const { webview } = fakeWebview('webview-a');
        const { tools } = await registry.toPayload(webview);
        assert.deepStrictEqual(tools.map(tool => tool.pluginName), ['change-detector', 'monotonic']);
        for (const tool of tools) {
            assert.strictEqual(tool.id, tool.pluginName);
            assert.ok(tool.uri && tool.mtime && tool.name && tool.version && tool.source);
        }
    });

    test('파일 수정 시 mtime이 바뀐다 (웹뷰 재import 키)', async () => {
        const before = (await registry.find('monotonic'))!.mtime;
        const entry  = path.join(pluginDir('monotonic'), 'index.js');
        const later  = new Date(Date.now() + 5_000);
        fs.utimesSync(entry, later, later);
        const after = (await registry.find('monotonic'))!.mtime;
        assert.notStrictEqual(after, before);
    });
});
