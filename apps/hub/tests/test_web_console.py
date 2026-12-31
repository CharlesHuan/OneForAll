"""Run the parts of the web console that show foreign text and protect secrets, without a browser."""
from fnmatch import fnmatchcase
import json
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import unittest


WEB = Path(__file__).resolve().parents[1] / "eva_hub" / "web"

# Just enough of a page to see which elements are built. Text can only arrive as text.
NODES = r"""
const assert = require('node:assert/strict');
class Node {
  constructor(tag) { this.tag = tag; this.kids = []; this.dataset = {} }
  append(...items) { for (const item of items) this.kids.push(...(item?.tag === '#' ? item.kids : [item])) }
  set textContent(text) { this.kids = [String(text)] }
  get size() { return this.kids.reduce((sum, kid) => sum + (kid.size || 1), 1) }
  get html() {
    const safe = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const attrs = Object.entries({href: this.href, rel: this.rel, start: this.start, colspan: this.colSpan, label: this.dataset.label})
      .filter(([, value]) => value).map(([name, value]) => ` ${name}="${value}"`).join('');
    const body = this.kids.map(kid => typeof kid === 'string' ? safe(kid) : kid.html).join('');
    return this.tag === '#' ? body : `<${this.tag}${attrs}>${body}</${this.tag}>`;
  }
}
"""


# A list and the text of what is open, as the style sheet shows them: one of the two on a phone, both on a wider screen.
PANES = NODES + r"""
let narrow = true;
const nodes = new Map(), resized = [];
const inFront = id => $('view-' + (id.startsWith('vault') ? 'vault' : 'chats')).classList.contains('reading');
function $(id) {
  if (!nodes.has(id)) {
    const classes = new Set(), node = new Node(id);
    nodes.set(id, Object.assign(node, {
      id, children: [], hidden: true, querySelector: () => null, replaceChildren(...kids) { this.kids = kids },
      classList: {add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name),
        toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name) }},
      getClientRects: () => (id.endsWith('-back') ? narrow && inFront(id) : !node.hidden && (!narrow || inFront(id))) ? [node] : [],
    }));
  }
  return nodes.get(id);
}
const getComputedStyle = ({id}) => ({display: id.endsWith('-back') && !narrow ? 'none' : 'block'});
const window = {scrollY: 0, scrollTo() {}, addEventListener: (type, run) => resized.push(run)};
const resize = value => { narrow = value; resized.forEach(run => run()) };
const settle = () => new Promise(resolve => setImmediate(resolve));
"""


# Dialogs of the console with a clock and timers that only move when a test wants it.
DIALOGS = r"""
const assert = require('node:assert/strict');
const listeners = {}, nodes = new Map(), order = [], timers = [];
const listen = target => (type, run) => { (target[type] ||= []).push(run) };
class Event { constructor(type) { this.type = type } preventDefault() { this.stopped = true } stopPropagation() { this.stopped = true } }
const DIALOG_FIELDS = {'dlg-vault': ['vf-name', 'vf-secret-pw', 'vf-passcode'], 'dlg-provision': ['prov-name', 'prov-token-out', 'prov-cfg-out']};
function $(id) {
  if (!nodes.has(id)) {
    const own = {}, form = {elements: [], closest: () => nodes.get(id)};
    nodes.set(id, {id, own, form, open: false, hidden: true, value: '', textContent: '', addEventListener: listen(own), reset() {}, cleaned: 0,
      querySelector: part => part === 'form' ? form : {replaceChildren() {}},
      querySelectorAll: () => form.elements,
      contains: () => false, append() {}, click() { return this.onclick() },
      focus() {}, select() { this.selectionStart = 0; this.selectionEnd = this.value.length },
      showModal() { this.open = true; order.push(this) },
      close() { if (this.open) { this.open = false; order.splice(order.indexOf(this), 1); this.dispatchEvent(new Event('close')) } },
      dispatchEvent(event) {
        event.target = this;
        listeners.close.forEach(run => run(event));
        if (!event.stopped) { this.cleaned++; this.onclose?.() }
      }});
    form.elements.push(...(DIALOG_FIELDS[id] || []).map($));
  }
  return nodes.get(id);
}
const document = {body: $('body'), addEventListener: listen(listeners),
  querySelectorAll: what => what === 'dialog form' ? Object.keys(DIALOG_FIELDS).map(id => $(id).form) : [...order]};
const nodeJobs = new Map(), clearVaultDetail = () => {}, setTimeout = (run, ms) => timers.push({run, ms}), clearTimeout = () => {};
const switchTab = () => {}, pendingHubUpdate = () => false;
let now = 1000;
const Date = {now: () => now};
const state = {tokenSaved: true, tokenPending: false};
const escape = () => { const event = new Event(''); event.key = 'Escape'; listeners.keydown.forEach(run => run(event)); return event.stopped };
"""


def dialog_code(js):
    return (js[js.index("const topDialog ="):js.index("async function api(")]
            + js[js.index("function askConfirm("):js.index("/* ==================== Bootstrap")])


@unittest.skipUnless(shutil.which("node"), "requires Node.js")
class WebConsoleTests(unittest.TestCase):
    def run_node(self, script):
        subprocess.run(["node", "-"], input=script, encoding="utf-8", check=True, timeout=30)

    def show(self, checks):
        page = "const document = {createElement: tag => new Node(tag), createDocumentFragment: () => new Node('#')};\n"
        self.run_node(NODES + page + (WEB / "markdown.js").read_text("utf-8")
                      + "\nconst show = text => renderMarkdown(text).html;\n" + checks)

    def test_markdown_shows_the_usual_blocks(self):
        cases = {
            "## 原因\n\n**重点：**后文 *斜体* ~~删~~ `a|b`": "<h4>原因</h4><p><strong>重点：</strong>后文 <em>斜体</em> <del>删</del> <code>a|b</code></p>",
            "1. 一\n   - 子项\n2. 二": '<ol start="1"><li>一<ul><li>子项</li></ul></li><li>二</li></ol>',
            "- [x] 完成\n- [ ] 没做": "<ul><li>☑ 完成</li><li>☐ 没做</li></ul>",
            "```ts\nconst x = 1 < 2\n\n# 注释\n```\n后": '<pre label="ts"><code>const x = 1 &lt; 2\n\n# 注释</code></pre><p>后</p>',
            "| 方案 | 耗时 |\n|---|---:|\n| `a|b` | 90 ms |": "<div><table><thead><tr><th>方案</th><th>耗时</th></tr></thead>"
                                                            "<tbody><tr><td><code>a|b</code></td><td>90 ms</td></tr></tbody></table></div>",
            "> 引用\n\n---\n第一行\n第二行": "<blockquote><p>引用</p></blockquote><hr></hr><p>第一行<br></br>第二行</p>",
            "snake_case_name 2*3*4 \\*星号\\*": "<p>snake_case_name 2*3*4 *星号*</p>",
        }
        self.show("for (const [text, html] of " + json.dumps(list(cases.items())) + ") assert.equal(show(text), html);")

    def test_markdown_loses_no_text(self):
        cases = {
            "| 命令 | 说明 |\n|---|---|\n| ps | grep node | 进程 |\n| x |":
                "<div><table><thead><tr><th>命令</th><th>说明</th></tr></thead><tbody><tr><td>ps</td><td>grep node | 进程</td></tr>"
                '<tr><td>x</td><td colspan="1"></td></tr></tbody></table></div>',
            "```src/app/server.ts:120\nx\n```": '<pre label="src/app/server.ts:120"><code>x</code></pre>',
            "C:\\Users\\me\\.eva-hub 和 \\\\server\\_share\\*": "<p>C:\\Users\\me\\.eva-hub 和 \\\\server\\_share\\*</p>",
            ".\\.venv\\Scripts 与 ~\\.ssh": "<p>.\\.venv\\Scripts 与 ~\\.ssh</p>",
            "1\\. 不是列表": "<p>1. 不是列表</p>",
        }
        self.show("for (const [text, html] of " + json.dumps(list(cases.items())) + ") assert.equal(show(text), html);")

    def test_markdown_never_builds_foreign_elements(self):
        self.show(r"""
assert.equal(show('<img src=x onerror=alert(1)><script>x</script>'),
  '<p>&lt;img src=x onerror=alert(1)>&lt;script>x&lt;/script></p>');
const link = (url, text) => `<a href="${url}" rel="noopener noreferrer">${text}</a>`;
assert.equal(show('[ok](https://example.org/a_(b)) 见 https://example.org/c。'),
  '<p>' + link('https://example.org/a_(b)', 'ok') + ' 见 ' + link('https://example.org/c', 'https://example.org/c') + '。</p>');
assert.equal(show('![图](https://example.org/p.png)'), '<p>' + link('https://example.org/p.png', '图片：图') + '</p>');
assert.equal(show('[a](https://example.org/a\\_b) https://example.org/a\\_b'),
  '<p>' + link('https://example.org/a_b', 'a') + ' ' + link('https://example.org/a_b', 'https://example.org/a_b') + '</p>');
assert.equal(show('[https://example.org](https://example.net/)'), '<p>' + link('https://example.net/', 'https://example.org') + '</p>');
assert.equal(show('见https://example.org/page查看'), '<p>见' + link('https://example.org/page', 'https://example.org/page') + '查看</p>');
for (const url of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', '//example.org', '/api/logout', 'src/a.ts:12']) {
  assert.equal(show(`[a](${url})`), '<p><span>a</span></p>', url);
}
""")

    def test_markdown_stays_fast_with_long_hostile_text(self):
        self.show(r"""
for (const text of ['**a '.repeat(50000), '['.repeat(200000), '[a](b '.repeat(33000), '>'.repeat(200000), 'a|b\n'.repeat(50000),
  '- a\n\n'.repeat(40000), Array.from({length: 600}, (_, n) => '`'.repeat(n + 1)).join(' '), '**a *b __c ~~d '.repeat(13000),
  '[]'.repeat(100000) + '](', '~'.repeat(199998) + '`', '` ' + 'x'.repeat(199997) + '`', '![a]('.repeat(40000),
  'a|'.repeat(2000) + '\n' + '-|'.repeat(2000) + '\n' + '|\n'.repeat(96000), 'a|'.repeat(50) + '\n' + '-|'.repeat(50) + '\n' + '|\n'.repeat(99800)]) {
  assert.ok(show(text).length >= text.length / 4, text.slice(0, 12));
  assert.ok(renderMarkdown(text).size <= text.length * 2.5, text.slice(0, 12));
}
assert.ok(!show('a|'.repeat(51) + '\n' + '-|'.repeat(51)).includes('<table>'), 'a browser needs long for very wide tables');
""")

    def test_dialogs_and_secrets(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(DIALOGS + dialog_code(js) + r"""
const form = $('dlg-vault'), question = $('dlg-confirm');
openForm(form);
assert.ok(!escape(), 'an untouched form closes');
$('vf-name').value = 'typed';
assert.ok(escape());
assert.deepEqual([form.open, question.open], [true, true]);
assert.ok(escape(), 'Escape answers only the question');
assert.deepEqual([form.open, question.open], [true, false]);
const cancel = new Event('cancel');
cancel.target = form;
form.own.cancel[0](cancel);
assert.ok(cancel.stopped && question.open);
question.close();
closeQuestions.set(form, () => []);
assert.ok(escape() && form.open && !question.open, 'no way out while an answer is awaited');

let hidden = 0;
state.vaultHide = () => { hidden++ };
state.vaultHideAt = now + REVEAL_MS;
listeners.visibilitychange[0]();
assert.equal(hidden, 0);
now += REVEAL_MS;
listeners.visibilitychange[0]();
listeners.visibilitychange[0]();
assert.equal(hidden, 1, 'an overdue secret goes as soon as the page is looked at');
state.vaultHide = () => { hidden++ };
enterAuthScreen('login', 'expired');
assert.equal(hidden, 2, 'no secret behind the sign-in page');
""")

    def test_node_ticket_and_public_ca(self):
        js = (WEB / "app.js").read_text("utf-8")
        panel = js[js.index("function publicNodeCA("):js.index("// Poll only a running check")]
        self.run_node(DIALOGS + dialog_code(js) + panel + r"""
const ca_pem = require('node:tls').rootCertificates[0].trim() + '\n';
const endpoint = 'https://relay.example.org:18090';
const code = Buffer.alloc(32, 1).toString('base64url');
const ticket = (fields = {}) => 'OFA1.' + Buffer.from(JSON.stringify({endpoint, ca_pem, ...fields})).toString('base64url') + '.' + code;
for (const bad of ['http://host.test', 'https://1.2.3.4', 'https://host.test:0', 'https://host.test:65536',
  'https://a@host.test', endpoint + '/..', endpoint + '?', endpoint + '#a', endpoint + '\\path']) {
  assert.throws(() => parseNodeTicket(ticket({endpoint: bad})), /配对信息无效/);
}
for (const bad of [ticket({extra: 1}), ticket({ca_pem: ca_pem + ca_pem}), ticket({ca_pem: ''}),
  ticket({ca_pem: ca_pem + '-----BEGIN ' + 'PRIVATE KEY-----'}), ticket().slice(0, -1), 'OFA1.invalid.' + code]) {
  assert.throws(() => parseNodeTicket(bad), /配对信息无效/);
}
const dialog = $('dlg-node'), form = $('node-form'), address = $('node-endpoint'), cert = $('node-ca');
const secret = $('node-code'), trust = $('node-trust'), http = $('node-http');
$('node-name').dataset = {};
$('node-priority').valueAsNumber = 20;
dialog.form.elements = [address, cert, secret, $('node-name')];
form.reset = () => { for (const item of dialog.form.elements) item.value = '' };
const paste = value => { secret.value = value; secret.oninput() };
const submit = () => form.onsubmit(new Event('submit'));
const calls = [], loadRemote = async () => {};
const api = async (path, body) => {
  calls.push({path, body});
  if (calls.length === 1) throw new Error('暂时不可达');
};
const el = tag => $(tag);
(async () => {
  $('node-add').click();
  http.checked = true;
  paste(ticket());
  assert.ok(address.readOnly && cert.readOnly && http.disabled && !http.checked);
  assert.equal(address.value, endpoint);
  assert.equal(cert.value, ca_pem.trim());
  assert.equal($('node-name').value, 'relay.example.org');
  assert.ok(!$('node-review').hidden && $('node-origin').textContent === endpoint);
  await submit();
  trust.checked = true;
  address.value = 'https://other.test';
  await submit();
  address.value = endpoint;
  cert.value = '';
  await submit();
  cert.value = ca_pem.trim();
  http.checked = true;
  await submit();
  assert.equal(calls.length, 0);
  paste(ticket());
  assert.ok(!trust.checked);
  trust.checked = true;
  await submit();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/admin/remote/nodes/pair');
  assert.deepEqual(calls[0].body, {name: 'relay.example.org', endpoint, ca_pem: ca_pem.trim(), allow_http: false,
    priority: 20, kind: 'relay', code});
  assert.ok(dialog.open && !$('node-save').disabled && !secret.value && !cert.value && !address.value);
  paste(ticket());
  trust.checked = true;
  await submit();
  assert.ok(!dialog.open && !secret.value);
  $('node-add').click();
  paste(ticket());
  paste(code);
  assert.ok(!address.readOnly && !cert.readOnly && !http.disabled && !trust.required && !cert.value);
  address.value = 'http://10.20.30.40:18090';
  http.checked = true;
  await submit();
  assert.ok(calls[2].body.allow_http && !calls[2].body.ca_pem);
  $('node-add').click();
  paste(ticket());
  enterAuthScreen('login', 'expired');
  assert.ok(!secret.value && !held.dialog && !held.texts.size);
  let saved;
  URL.createObjectURL = blob => { saved = blob; return 'blob:local' };
  $('a').onclick = () => {};
  nodeCADownload({endpoint, ca_pem}).click();
  assert.equal($('a').download, 'relay.example.org-ca.crt');
  assert.equal(await saved.text(), ca_pem);
})();
""")

    def test_mobile_routes_download_preserves_signed_payload(self):
        html = (WEB / "index.html").read_text("utf-8")
        self.assertRegex(html, r'<button [^>]*id="btn-export-mobile-routes"[^>]*>导出手机线路</button>')
        js = (WEB / "app.js").read_text("utf-8")
        api = js[js.index("async function api("):js.index("async function copyText(")]
        export = js[js.index("function downloadFile("):js.index("function routeRow(")]
        self.run_node(DIALOGS + dialog_code(js) + api + export + r"""
const button = $('btn-export-mobile-routes'), el = tag => $(tag), ERROR_TEXT = {};
const envelope = {schemaVersion: 3, publicKey: 'test', payload: '{ "name" : "主线路\\n备用", "routes": [] }\n', signature: 'test'};
let result = envelope, request, saved, downloads = 0;
const fetch = async (path, options) => {
  request = {path, ...options};
  return {ok: !result.error, status: result.error ? 400 : 200, json: async () => result};
};
URL.createObjectURL = blob => { saved = blob; return 'blob:local' };
$('a').onclick = () => { downloads++ };
(async () => {
  const pending = button.click();
  assert.ok(button.disabled);
  await pending;
  assert.equal(request.path, '/api/admin/remote/mobile-routes');
  assert.equal(request.method, 'POST');
  assert.equal(request.credentials, 'same-origin');
  assert.equal(request.body, '{}');
  assert.equal(downloads, 1);
  assert.equal($('a').download, 'OneForAll-routes.json');
  assert.equal(saved.type, 'application/json');
  assert.deepEqual(JSON.parse(await saved.text()), envelope);
  assert.ok(!button.disabled);
  for (result of [{...envelope, payload: {}}, {...envelope, signature: ''}, {error: '请先启用至少一条主中继线路。'}]) {
    await button.click();
    assert.equal(downloads, 1);
    assert.ok(!button.disabled);
    assert.equal($('toast').className, 'bad');
  }
  assert.match($('toast').textContent, /请先启用/);
})();
""")

    def test_node_probes_are_manual_and_bound_to_the_current_target(self):
        html = (WEB / "index.html").read_text("utf-8")
        self.assertRegex(html, r'<button type="button"[^>]*id="node-probe">测试连通性</button>')
        js = (WEB / "app.js").read_text("utf-8")
        panel = (js[js.index("function publicNodeCA("):js.index("// Poll only a running check")]
                 + js[js.index("function nodeJob("):js.index("let remoteLoadSeq")])
        self.run_node(DIALOGS + dialog_code(js) + panel + r"""
const calls = [], path = '/api/admin/remote/nodes/probe';
const api = (path, body, opts) => new Promise((resolve, reject) => calls.push({path, body, opts, resolve, reject}));
const el = (tag, className, textContent) => ({tag, className, textContent, dataset: {}, children: [],
  append(...items) { this.children.push(...items) }, setAttribute(name, value) { this[name] = value }});
const endpoint = 'https://relay.example.org:8443', ca_pem = require('node:tls').rootCertificates[0].trim();
const ticket = 'OFA1.' + Buffer.from(JSON.stringify({endpoint, ca_pem})).toString('base64url') + '.' + 'x'.repeat(43);
const address = $('node-endpoint'), ca = $('node-ca'), trust = $('node-trust'), http = $('node-http');
const button = $('node-probe'), result = $('node-probe-result');
const success = {ok: true, latency_ms: 24, message: 'HTTPS 正常'};
const failure = {ok: false, latency_ms: 1250, message: 'TLS 握手超时'};
$('node-name').dataset = {};
http.checked = false;
// An unresolved promise alone would let Node exit successfully.
let completed = false;
process.on('beforeExit', () => assert.ok(completed, 'all probe responses handled'));
(async () => {
  $('node-add').click();
  await button.click();
  assert.match(result.textContent, /地址/);
  assert.equal(calls.length, 0);
  address.value = ' relay.example.org:8443 ';
  address.oninput();
  const first = button.click();
  await $('node-form').onsubmit(new Event('submit'));
  await button.click();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, path);
  assert.deepEqual(calls[0].body, {endpoint: 'relay.example.org:8443', ca_pem: '', allow_http: false});
  // Otherwise the page gives up before the Hub knows that its name server does not answer (20 s).
  assert.ok(calls[0].opts.timeout > 25000);
  assert.ok(button.disabled && !$('node-save').disabled);
  address.value = endpoint;
  address.oninput();
  const second = button.click();
  calls[0].resolve(failure);
  await first;
  assert.ok(button.disabled && !result.textContent.includes(failure.message));
  calls[1].resolve(success);
  await second;
  assert.match(result.textContent, /主 Hub.*节点.*\/health.*24 ms.*HTTPS 正常/);
  assert.ok(!button.disabled);
  ca.value = ca_pem;
  ca.oninput();
  assert.equal(result.textContent, '');
  $('node-code').value = ticket;
  $('node-code').oninput();
  await button.click();
  assert.match(result.textContent, /信任/);
  trust.checked = true;
  trust.onchange();
  http.checked = true;
  await button.click();
  assert.equal(calls.length, 2);
  http.checked = false;
  http.onchange();
  const trusted = button.click();
  assert.deepEqual(calls[2].body, {endpoint, ca_pem, allow_http: false});
  calls[2].resolve(failure);
  await trusted;
  assert.match(result.textContent, /1250 ms.*TLS 握手超时/);
  assert.equal($('node-code').value, ticket);
  const previous = button.click();
  $('node-cancel').click();
  $('node-add').click();
  calls[3].resolve(success);
  await previous;
  assert.ok(!button.disabled && !result.textContent);

  const node = {realm_id: 'branch', name: 'Branch', endpoint, update: {state: 'legacy'}};
  const draw = (item = node) => {
    const info = nodeRow(item, true).children[0].children;
    return [info.find(c => c.textContent === '测试连通性'), info.find(c => c.role === 'status')];
  };
  let [check, status] = draw();
  assert.equal(calls.length, 4);
  const paired = check.onclick();
  [check, status] = draw();
  assert.ok(check.disabled);
  await check.onclick();
  assert.equal(calls.length, 5);
  assert.equal(calls[4].path, path);
  assert.deepEqual(calls[4].body, {realm_id: 'branch'});
  calls[4].reject(new Error('主 Hub 暂时不可达'));
  await paired;
  assert.equal(status.textContent, '主 Hub 暂时不可达');
  assert.ok(!check.disabled);
  const retry = check.onclick();
  calls[5].resolve(success);
  await retry;
  assert.match(draw()[1].textContent, /24 ms.*HTTPS 正常/);
  assert.ok(!draw({...node, endpoint: 'https://new.example.org'})[1].textContent);
  assert.equal(calls.length, 6);
  assert.equal(timers.length, 0);
  completed = true;
})().catch(error => { console.error(error); process.exitCode = 1 });
""")

    def test_an_expired_session_keeps_forms_out_of_the_page(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(DIALOGS + dialog_code(js) + r"""
const form = $('dlg-vault'), name = $('vf-name'), password = $('vf-secret-pw'), passcode = $('vf-passcode');
const expire = () => enterAuthScreen('login', 'expired.');
const type = () => { openForm(form); name.value = 'typed'; password.value = 'secret'; passcode.value = 'admin' };
const page = () => [order.length, name.value, password.value, passcode.value].join();
type();
expire();
assert.equal(page(), '0,,,', 'nothing typed stays in the page');
assert.equal(form.cleaned, 0, 'and nothing is lost');
expire();
assert.match($('login-error').textContent, /^expired\..*10 分钟/, 'the page says so, also after a second answer');
enterWorkspace();
assert.equal(page(), '1,typed,secret,', 'all but the passcode comes back');
form.close();
assert.equal(form.cleaned, 1, 'closing it later cleans up as usual');

name.value = password.value = '';
type();
expire();
assert.equal(timers.at(-1).ms, HOLD_MS);
timers.at(-1).run();
assert.equal(form.cleaned, 2, 'it is cleaned up when the time is over');
assert.match($('login-error').textContent, /已经清除/);
enterWorkspace();
assert.equal(page(), '0,,,');

type();
expire();
now += HOLD_MS;
enterWorkspace();
assert.equal(page(), '0,,,', 'the timer of a sleeping computer is late');
assert.equal(form.cleaned, 3);

openForm(form);
expire();
assert.equal($('login-error').textContent, 'expired.');
enterWorkspace();
assert.deepEqual([order.length, form.cleaned], [0, 4], 'an untouched form does not come back');
type();
enterAuthScreen('login');
enterWorkspace();
assert.deepEqual([order.length, form.cleaned], [0, 5], 'nor does anything after signing out');
""")

    def test_a_new_token_is_neither_shown_nor_lost(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(DIALOGS + dialog_code(js) + r"""
let answer, copied = true;
const api = () => new Promise(resolve => { answer = () => resolve({token: 'eva_token'}) });
const provMatrix = {getChecked: () => ({})}, preferredMcp = () => 'url', copyText = async () => copied;
const loadDevices = () => {}, loadOverview = () => {};
""" + js[js.index("const tokenQuestion ="):js.index("const REMOTE_STATES = {")] + r"""
const dialog = $('dlg-provision'), token = $('prov-token-out'), config = $('prov-cfg-out');
const create = () => { $('prov-input-area').hidden = false; $('prov-result-area').hidden = true; openForm(dialog); $('prov-name').value = 'PC'; return $('provision-form').own.submit[0](new Event('submit')) };
const expire = () => enterAuthScreen('login', 'expired');
const copy = (target, from, to) => { Object.assign(target, {selectionStart: from, selectionEnd: to}); $('prov-result-area').own.copy[0]({target}); return state.tokenSaved };
(async () => {
  let created = create();
  answer(); await created;
  expire();
  assert.deepEqual([dialog.open, token.value, config.value], [false, '', ''], 'not on the sign-in page');
  enterWorkspace();
  assert.ok(dialog.open && token.value === 'eva_token' && config.value.includes('eva_token'), 'but after signing in');

  for (const [target, from, to] of [[token, 0, 4], [token, 1, 9], [config, 0, 40], [{}, 0, 0]]) assert.equal(copy(target, from, to), false, 'only a part was copied');
  $('prov-done').onclick();
  assert.ok($('dlg-confirm').open && dialog.open, 'so closing asks');
  $('dlg-confirm').close();
  copied = false;
  await $('prov-copy-token').onclick();
  assert.equal(state.tokenSaved, false);
  assert.equal(copy(token, token.selectionStart, token.selectionEnd), true, 'without access to the clipboard all of it is selected');
  $('prov-done').onclick();
  assert.deepEqual([dialog.open, token.value, config.value], [false, '', '']);

  created = create();
  expire();
  answer(); await created;
  assert.deepEqual([dialog.open, token.value, config.value], [false, '', ''], 'an answer after the end of the session');
  timers.at(-1).run();
  assert.match($('login-error').textContent, /撤销刚创建的设备/);
  enterWorkspace();
  assert.deepEqual([order.length, token.value, state.tokenSaved], [0, '', true]);
})().catch(error => { console.error(error); process.exitCode = 1 });
""")

    def chats(self, checks):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(PANES + r"""
const waiting = [], said = [], nothing = () => {};
const el = () => new Node(''), fmtTime = String, COMP_META = {full: {}}, SOURCE_NAMES = {}, UUID_RE = /x/;
const state = {chatSelectedKey: '', chatDetail: null, chatTree: null, chatLoadedMsgs: []};
const api = (path, body) => new Promise((done, fail) => waiting.push({key: body.chat_key, from: body.start_seq, done, fail}));
const showToast = note => said.push(note), showError = error => said.push(error.message);
const renderSummaryPane = nothing, renderMessagesPane = nothing, switchReaderTab = nothing, loadChats = async () => {};
$('codex-folder-tree').querySelectorAll = () => ['a', 'b'].map(key => Object.assign($('row-' + key), {dataset: {key}}));
let chatOpenSeq = 0;
""" + js[js.index("/* On a phone the list and the text take turns"):js.index("function pruneLocalChatTree(")]
                      + js[js.index("function selectChatRow("):js.index("/* What people typed")]
                      + js[js.index("$('btn-load-more-msgs').onclick"):js.index("function handoffPrompt(")]
                      + js[js.index("$('btn-archive-chat').onclick"):js.index("$('btn-delete-chat').onclick")] + r"""
const answer = async (request, synced_at = 1) => {
  request.done({chat_key: request.key, title: request.key, completeness: 'full', synced_at, messages: [request.from], pagination: {next_seq: request.from + 60}});
  await settle();
};
const click = id => { $(id).onclick(); return waiting.pop() }, more = () => click('btn-load-more-msgs'), back = () => click('chats-back');
const open = key => { openChatReader(key); return waiting.pop() };
// What the text shows and from which message on, what the list marks, whether the text can be seen, how many requests wait
const page = () => [state.chatDetail?.chat_key, state.chatLoadedMsgs.join('+'), ['a', 'b'].filter(key => $('row-' + key).classList.contains('selected')).join(),
  isVisible('chat-reader-body') ? 'text' : 'list', waiting.length].join();
(async () => {
""" + checks + r"""
})().catch(error => { console.error(error); process.exitCode = 1 });
""")

    def test_a_late_answer_takes_nobody_back(self):
        self.chats(r"""
for (narrow of [true, false]) {
  await answer(open('a'));
  await answer(more());
  assert.equal(page(), 'a,1+61,a,text,0', 'more of the same conversation');
  await answer(more(), 2);
  assert.equal(page(), 'a,1+61,a,text,1', 'it has changed and is read again');
  await answer(waiting.pop(), 2);
  assert.equal(page(), 'a,1,a,text,0');

  let late = more(), next = open('b');
  await answer(late, 3);
  assert.equal(page(), 'a,1,b,text,0', 'b has been chosen and stays chosen');
  await answer(next);
  assert.equal(page(), 'b,1,b,text,0');

  said.length = 0;
  late = more();
  next = open('a');
  late.fail(new Error('late'));
  open('c').fail(new Error('c'));
  await settle();
  assert.equal(page(), 'b,1,b,text,0', 'the list marks what is still shown');
  assert.deepEqual(said, ['c']);
  await answer(next);
  assert.equal(page(), 'b,1,b,text,0');

  const change = click('btn-archive-chat');
  next = open('a');
  change.done({});
  await settle();
  assert.equal(page(), 'b,1,a,text,0', 'b is not read again');
  await answer(next);

  next = open('a');
  clearChatReader();
  await answer(next);
  assert.equal(page(), ',,,list,0', 'what was closed stays closed');
}
""")

    def test_whoever_goes_back_to_the_list_stays_there(self):
        self.chats(r"""
await answer(open('a'));
await answer(more(), 2);
let again = waiting.pop();
back();
said.length = 0;
await answer(again, 2);
assert.equal(page(), 'a,1,a,list,0', 'the second request was on its way');
assert.equal(state.chatDetail.synced_at, 2, 'its answer waits behind the list');

await answer(open('a'), 2);
let late = more();
back();
await answer(late, 3);
await answer(waiting.pop(), 3);
assert.equal(page(), 'a,1,a,list,0', 'the first request was on its way');

await answer(open('a'), 3);
const change = click('btn-archive-chat');
back();
change.done({});
await settle();
await answer(waiting.pop(), 4);
assert.equal(page(), 'a,1,a,list,0', 'a change was on its way');
assert.equal(state.chatDetail.synced_at, 4);

// No message about a text that nobody sees, but one about a choice that failed
for (const changed of [false, true]) {
  await answer(open('a'), 4);
  late = more();
  if (changed) {
    await answer(late, 5);
    late = waiting.pop();
  }
  back();
  said.length = 0;
  late.fail(new Error('late'));
  await settle();
  assert.deepEqual([page(), ...said], ['a,1,a,list,0']);
}
open('b').fail(new Error('b'));
await settle();
assert.deepEqual([page(), ...said], ['a,1,a,list,0', 'b']);
resize(true);
assert.equal(page(), 'a,1,a,list,0', 'a keyboard that opens is no reason either');

// Chosen side by side, and the window has got narrow before the answer was there
resize(false);
late = open('b');
resize(true);
assert.equal(page(), 'a,1,b,text,0');
back();
await answer(late);
assert.equal(page(), 'b,1,b,list,0');

late = open('a');
await answer(late, 4);
assert.equal(page(), 'a,1,a,text,0', 'a new choice opens it as ever');
""")

    def test_the_text_works_when_a_narrow_window_gets_wide(self):
        self.chats(r"""
await answer(open('a'));
back();
assert.equal(page(), 'a,1,a,list,0');
resize(false);
assert.equal(page(), 'a,1,a,text,0');
await answer(more());
assert.equal(page(), 'a,1+61,a,text,0', 'without choosing it again');
assert.equal(state.chatNextSeq, 121);
await answer(more(), 2);
await answer(waiting.pop(), 2);
assert.equal(page(), 'a,1,a,text,0', 'a changed conversation is read again');
resize(true);
assert.equal(page(), 'a,1,a,text,0', 'it stays in front when the window gets narrow again');
resize(false);

const late = more(), next = open('b');
await answer(late, 2);
assert.equal(page(), 'a,1,b,text,0', 'b has been chosen and stays chosen');
await answer(next);
resize(true);
assert.equal(page(), 'b,1,b,text,0');

// The window gets wide while the answer is on its way
const slow = more();
back();
resize(false);
await answer(slow);
assert.equal(page(), 'b,1+61,b,text,0');
""")

    def test_a_late_vault_answer_takes_nobody_back(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(PANES + r"""
let confirm, waiting = [], lists = 0, forms = 0, version = 1, slow = [];
const el = (tag, cls, text = '') => { const node = new Node(tag); node.append(text); return node };
const button = (text, node = $('vault-detail-body')) => node.onclick && node.kids.includes(text) ? node
  : (node.kids || []).map(kid => button(text, kid)).find(Boolean);
const state = {vaultSelectedId: ''}, POLICY_META = {catalog_only: {}}, fmtTime = String;
const nothing = () => {}, clearVaultReveal = nothing, showToast = nothing, loadOverview = nothing, showError = nothing;
const loadVault = () => { lists++ }, askConfirm = (title, text, danger, run) => { confirm = run };
const openForm = () => { forms++ }, Option = class {};
$('vg-form').reset = nothing;
Object.assign($('vg-permission'), {options: [{}, {}, {}], selectedOptions: []});
const api = (path, {id} = {}) => !path.endsWith('/detail') ? new Promise(done => waiting.push(done))
  : new Promise(done => { const go = () => done({id, name: id + version, aliases: [], versions: [{version}]}); if (slow) slow.push(go); else go() });
""" + js[js.index("/* On a phone the list and the text take turns"):js.index("function clearChatReader(")]
            + js[js.index("async function vaultAuthorization("):js.index("$('btn-vault-verify').onclick")]
            + js[js.index("let vaultOpenSeq = 0;"):js.index("function renderRevealedSecret(")] + r"""
const texts = node => node.kids?.flatMap(texts) ?? [node];
// What the list marks, which version of it the text shows, and whether the text can be seen
const page = () => [state.vaultSelectedId, texts($('vault-detail-body')).find(Boolean), isVisible('vault-detail-body') ? 'text' : 'list'].join();
const leave = {stays: nothing, 'opens another': () => openVaultDetail('b'), 'goes back': () => $('vault-back').onclick()};
(async () => {
  slow = null;
  for (narrow of [true, false]) {
    for (const [what, how, after] of [
      ['回滚此版本', 'stays', 'a,a2,text'], ['回滚此版本', 'opens another', 'b,b1,text'],
      ['删除', 'stays', ',,list'], ['删除', 'opens another', 'b,b1,text'],
      ...narrow ? [['回滚此版本', 'goes back', 'a,a2,list'], ['删除', 'goes back', ',,list']] : []]) {
      version = 1;
      await openVaultDetail('a');
      button(what).onclick();
      const done = confirm();
      await leave[how]();
      lists = 0;
      version = 2;
      waiting.pop()({});
      await done;
      await settle();
      assert.equal(page(), after, what + ', ' + how);
      assert.equal(lists, 1, 'the list shows the change in any case');
    }
  }

  // The entry is read again when somebody goes back to the list.
  narrow = true;
  await openVaultDetail('a');
  slow = [];
  version = 3;
  reloadVault('a');
  $('vault-back').onclick();
  slow.pop()();
  await settle();
  assert.equal(page(), 'a,a3,list');
  resize(false);
  assert.equal(page(), 'a,a3,text');
  resize(true);
  assert.equal(page(), 'a,a3,text');

  // The form for a grant waits for the list of devices.
  slow = null;
  for (const [how, after] of [['stays', 1], ['opens another', 0], ['goes back', 0]]) {
    await openVaultDetail('a');
    forms = 0;
    const asked = vaultAuthorization({id: 'a'});
    await leave[how]();
    waiting.pop()({devices: [{id: 'd', status: 'approved', scopes: {vault_catalog: true}}]});
    await asked;
    assert.equal(forms, after, how);
  }
})().catch(error => { console.error(error); process.exitCode = 1 });
""")

    def test_conversations_can_be_read_without_the_markdown_script(self):
        js = (WEB / "app.js").read_text("utf-8")
        code = js[js.index("function messageText("):js.index("$('btn-raw-text').onclick")]
        self.run_node(NODES + r"""
const state = {}, el = (tag, cls, text) => { const node = new Node(tag); if (text) node.textContent = text; return node };
""" + code + r"""
assert.equal(messageText('**text**').html, '<pre>**text**</pre>');
""")
        self.show("const state = {}, el = (tag, cls, text) => { const node = new Node(tag); if (text) node.textContent = text; return node };\n"
                  + code + r"""
assert.equal(messageText('**text**').html, '<div><p><strong>text</strong></p></div>');
assert.equal(messageText('**text**', false).html, '<pre>**text**</pre>');
""")

    def test_long_lists_have_an_end(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(r"""
const assert = require('node:assert/strict');
const LIST_PAGE = 2, document = {};
let entries = ['a', 'b', 'c', 'd', 'e'], answer = {items: []};
const el = () => ({});
const api = async (path, {limit}) => ({total: entries.length, items: entries.slice(0, limit)});
""" + js[js.index("function showMore("):js.index("let vaultLoadSeq")] + r"""
(async () => {
  const load = async more => { answer = await loadList('/list', {}, answer.items, more); return answer.items.join('') };
  assert.equal(await load(false), 'ab');
  assert.equal(await load(true), 'abcd');
  assert.equal(await load(false), 'abcd', 'a refresh keeps what is open');
  entries = ['new ', ...entries];
  assert.equal(await load(true), 'new abcde', 'an entry added in the meantime is not left out');
  assert.equal(answer.items.length, answer.total);
  entries = entries.filter(id => id !== 'b' && id !== 'c');
  assert.equal(await load(false), 'new ade');

  let button;
  const box = {contains: () => false, replaceChildren(text, node) { button = node }};
  showMore(box, 2, 5, async () => assert.ok(button.disabled));
  await button.onclick();
  assert.ok(!box.hidden && !button.disabled, 'another try is possible after an error');
  showMore(box, 5, 5);
  assert.ok(box.hidden);
})().catch(error => { console.error(error); process.exitCode = 1 });
""")

    def test_the_remote_page_names_only_steps_that_can_be_taken(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(r"""
const assert = require('node:assert/strict');
""" + js[js.index("function remoteSummary("):js.index("function renderRemote(")] + r"""
const on = [{enabled: false}, {enabled: true}], off = [{enabled: false}], approved = [{status: 'paused'}, {status: 'approved'}], paused = [{status: 'paused'}];
// Routes from a file: there is no button for a new one and none to enable one.
for (const routes of [[], off]) {
  assert.match(remoteSummary(routes, approved, [], [], true), /EVA_HUB_ROUTES_FILE/);
  assert.doesNotMatch(remoteSummary(routes, approved, [], [], true), /「/);
}
assert.match(remoteSummary([], approved, [], [], false), /「\+ 新增线路」/);
assert.match(remoteSummary(off, approved, [], [], false), /「启用」/);
// Only an approved computer has the button for remote control.
assert.match(remoteSummary(on, approved, [], [], false), /「开启远程控制」/);
for (const devices of [paused, []]) assert.match(remoteSummary(on, devices, [], [], false), /「设备网络」/);
assert.match(remoteSummary(on, approved, approved, [], true), /都不在线/);
assert.match(remoteSummary(on, approved, approved, [{}, {}], true), /^2 台电脑在线/);
""")

    def test_the_image_holds_all_files_and_their_licenses(self):
        hub = WEB.parents[1]
        rules = (hub / "Dockerfile.dockerignore").read_text("utf-8").split()
        self.assertEqual(rules.pop(0), "**")
        for file in (path for path in WEB.rglob("*") if path.is_file()):
            name = PurePosixPath("hub") / file.relative_to(hub).as_posix()
            # Docker needs a line for each folder on the way as well. A * ends at the next slash.
            for part in map(str, (name, *list(name.parents)[:-1])):
                self.assertTrue(any(fnmatchcase(part, rule[1:].rstrip("/")) and part.count("/") == rule.rstrip("/").count("/")
                                    for rule in rules), f"{part} is missing in the image")
        for name in ("Ark-Pixel-Font.txt", "Pixelarticons.txt"):
            self.assertEqual((WEB / "licenses" / name).read_bytes(), (hub.parents[1] / "licenses" / name).read_bytes())


if __name__ == "__main__":
    unittest.main()
