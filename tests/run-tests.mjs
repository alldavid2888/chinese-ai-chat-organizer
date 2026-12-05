import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { indexedDB, IDBKeyRange, IDBRequest, IDBTransaction, IDBCursor, IDBDatabase } from 'fake-indexeddb';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ext = join(root, 'extension');

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (extra ? ' :: ' + extra : '')); }
}

function loadIntoWindow(window, file) {
  window.eval(readFileSync(join(ext, file), 'utf8'));
}

/* ---------- 1. Manifest ---------- */
const manifest = JSON.parse(readFileSync(join(ext, 'manifest.json'), 'utf8'));
check('manifest is MV3', manifest.manifest_version === 3);
check('manifest permissions minimal', JSON.stringify([...manifest.permissions].sort()) === JSON.stringify(['downloads', 'sidePanel', 'storage']), JSON.stringify(manifest.permissions));
check('manifest hosts only DeepSeek+Kimi', manifest.host_permissions.length === 3 && manifest.host_permissions.every(h => /deepseek\.com|kimi\.com/.test(h)), JSON.stringify(manifest.host_permissions));
check('manifest has side panel + service worker', !!manifest.side_panel && !!manifest.background.service_worker);

/* ---------- 2. DeepSeek adapter ---------- */
const dsHtml = readFileSync(join(root, 'tests/fixtures/deepseek.html'), 'utf8');
const dsDom = new JSDOM(dsHtml, { url: 'https://chat.deepseek.com/a/chat/s/conv-aaa111', runScripts: 'outside-only' });
loadIntoWindow(dsDom.window, 'src/markdown.js');
loadIntoWindow(dsDom.window, 'src/adapters.js');
const dsAdapters = dsDom.window.CAO_adapters;
const ds = dsAdapters.adapterForHost('chat.deepseek.com');
check('deepseek adapter resolved', !!ds);

const dsList = ds.listConversations(dsDom.window.document);
check('deepseek list import count=3', dsList.length === 3, JSON.stringify(dsList));
check('deepseek list ids from URL', dsList.map(c => c.id).join(',') === 'conv-aaa111,conv-bbb222,conv-ccc333', JSON.stringify(dsList.map(c => c.id)));
check('deepseek list titles', dsList[0].title === '正则表达式问题' && dsList[1].title === '南京旅行计划');

const dsConv = dsAdapters.extractCurrent(ds, dsDom.window.document);
check('deepseek current id', dsConv.id === 'conv-aaa111', dsConv.id);
check('deepseek messages count=3', dsConv.messages.length === 3, JSON.stringify(dsConv.messages.map(m => m.role)));
check('deepseek roles user/assistant/user', dsConv.messages.map(m => m.role).join(',') === 'user,assistant,user');
const dsMd = dsDom.window.CAO_markdown.conversationToMarkdown(dsConv);
check('deepseek export has code fence with language', dsMd.includes('```regex') && dsMd.includes('^1[3-9]\\d{9}$'));
check('deepseek export has GFM table', dsMd.includes('| 运营商 | 号段 |') && dsMd.includes('| 移动 | 138 |'));
check('deepseek export excludes thinking chain', !dsMd.includes('思考过程不应进入导出'));
check('deepseek export has role sections', dsMd.includes('## 用户') && dsMd.includes('## DeepSeek'));

const dsStatus = dsAdapters.statusFor(ds, dsDom.window.document);
check('deepseek status ok', dsStatus.needsUpdate === false && dsStatus.listCount === 3 && dsStatus.messageCount === 3, JSON.stringify(dsStatus));

/* ---------- 3. Kimi adapter ---------- */
const kimiHtml = readFileSync(join(root, 'tests/fixtures/kimi.html'), 'utf8');
const kimiDom = new JSDOM(kimiHtml, { url: 'https://www.kimi.com/chat/kimi-001', runScripts: 'outside-only' });
loadIntoWindow(kimiDom.window, 'src/markdown.js');
loadIntoWindow(kimiDom.window, 'src/adapters.js');
const kimiAdapters = kimiDom.window.CAO_adapters;
const kimi = kimiAdapters.adapterForHost('www.kimi.com');
check('kimi adapter resolved', !!kimi);

const kimiList = kimi.listConversations(kimiDom.window.document);
check('kimi list import count=2 (history excluded)', kimiList.length === 2, JSON.stringify(kimiList));
check('kimi list ids', kimiList.map(c => c.id).join(',') === 'kimi-001,kimi-002');

const kimiConv = kimiAdapters.extractCurrent(kimi, kimiDom.window.document);
check('kimi messages count=2', kimiConv.messages.length === 2, JSON.stringify(kimiConv.messages.map(m => m.role)));
check('kimi roles user/assistant', kimiConv.messages.map(m => m.role).join(',') === 'user,assistant');
const kimiMd = kimiDom.window.CAO_markdown.conversationToMarkdown(kimiConv);
check('kimi export keeps heading + nested list + quote', kimiMd.includes('## 季度报告提纲') && kimiMd.includes('1. 业务概览') && kimiMd.includes('> 先讲结论，再讲数据。'));
check('kimi export keeps link', kimiMd.includes('[报告模板](https://example.com/report)'));
check('kimi safe filename', kimiDom.window.CAO_markdown.safeFilename('季度报告提纲') === '季度报告提纲.md');

/* ---------- 4. Adapter needs-update state ---------- */
const emptyDom = new JSDOM('<!DOCTYPE html><html><head><title>x</title></head><body><div>登录</div></body></html>', { url: 'https://chat.deepseek.com/', runScripts: 'outside-only' });
loadIntoWindow(emptyDom.window, 'src/markdown.js');
loadIntoWindow(emptyDom.window, 'src/adapters.js');
const emptyStatus = emptyDom.window.CAO_adapters.statusFor(emptyDom.window.CAO_adapters.adapterForHost('chat.deepseek.com'), emptyDom.window.document);
check('empty page reports needsUpdate', emptyStatus.needsUpdate === true, JSON.stringify(emptyStatus));

/* ---------- 5. Background: storage, folders, search, export ---------- */
function makeStorageArea() {
  const data = {};
  return {
    get(keys, cb) {
      const out = {};
      (Array.isArray(keys) ? keys : [keys]).forEach(k => { if (k in data) out[k] = data[k]; });
      cb(out);
    },
    set(obj, cb) { Object.assign(data, obj); if (cb) cb(); }
  };
}
const bgContext = {
  console,
  setTimeout, clearTimeout,
  indexedDB, IDBKeyRange, IDBRequest, IDBTransaction, IDBCursor, IDBDatabase,
  chrome: {
    runtime: { onMessage: { addListener() {} }, lastError: null },
    storage: { local: makeStorageArea(), session: makeStorageArea() },
    sidePanel: { setPanelBehavior: () => Promise.resolve() },
    tabs: { sendMessage() {} }
  }
};
bgContext.globalThis = bgContext;
vm.createContext(bgContext);
vm.runInContext(readFileSync(join(ext, 'src/background.js'), 'utf8'), bgContext);
const bg = bgContext.__CAO_BACKGROUND__;
check('background loaded', !!bg);

const imp = await bg.handleMessage({ type: 'CAO_IMPORT_LIST', site: 'deepseek', siteLabel: 'DeepSeek', conversations: dsList }, {});
check('background import list', imp.ok && imp.count === 3, JSON.stringify(imp));

const idx = await bg.handleMessage({
  type: 'CAO_INDEX_MESSAGES',
  conversation: { site: dsConv.site, siteLabel: dsConv.siteLabel, id: dsConv.id, title: dsConv.title, url: dsConv.url },
  messages: dsConv.messages
}, {});
check('background index messages', idx.ok && idx.messageCount === 3, JSON.stringify(idx));

const idx2 = await bg.handleMessage({
  type: 'CAO_INDEX_MESSAGES',
  conversation: { site: dsConv.site, siteLabel: dsConv.siteLabel, id: dsConv.id, title: dsConv.title, url: dsConv.url },
  messages: [{ key: 'm4', role: 'assistant', text: '邮箱格式可以用简单校验', markdown: '邮箱格式可以用简单校验' }]
}, {});
check('background merges virtualized messages', idx2.ok && idx2.messageCount === 4, JSON.stringify(idx2));

const search = await bg.handleMessage({ type: 'CAO_SEARCH_FULLTEXT', query: '手机号' }, {});
check('full-text search finds indexed content', search.ok && search.results.length >= 1 && search.results[0].title === '正则表达式问题', JSON.stringify(search.results));

const searchMiss = await bg.handleMessage({ type: 'CAO_SEARCH_FULLTEXT', query: '不存在的词组xyz' }, {});
check('full-text search miss returns empty', searchMiss.ok && searchMiss.results.length === 0);

const folder = await bg.handleMessage({ type: 'CAO_CREATE_FOLDER', name: '工作' }, {});
check('create folder', folder.ok && !!folder.folder.id, JSON.stringify(folder));
await bg.handleMessage({ type: 'CAO_SET_FOLDER', key: 'deepseek:conv-aaa111', folderId: folder.folder.id }, {});
await bg.handleMessage({ type: 'CAO_SET_PIN', key: 'deepseek:conv-aaa111', pinned: true }, {});

const state = await bg.handleMessage({ type: 'CAO_GET_STATE' }, {});
check('state persists folder assignment + pin', state.ok && state.assignments['deepseek:conv-aaa111'] === folder.folder.id && state.pins['deepseek:conv-aaa111'] === true, JSON.stringify({ a: state.assignments, p: state.pins }));
check('state lists 3 conversations, 1 indexed', state.conversations.length === 3 && state.conversations.filter(c => c.indexed).length === 1, JSON.stringify(state.conversations));

const titleHits = state.conversations.filter(c => c.title.toLowerCase().includes('正则'));
check('title search over imported list', titleHits.length === 1 && titleHits[0].id === 'conv-aaa111');

const batch = await bg.handleMessage({ type: 'CAO_EXPORT_BATCH', keys: ['deepseek:conv-aaa111', 'deepseek:conv-bbb222'] }, {});
check('batch export returns only indexed docs', batch.ok && batch.docs.length === 1 && batch.docs[0].messages.length === 4, JSON.stringify(batch.docs.map(d => d.key)));

const badIntent = await bg.handleMessage({ type: 'CAO_SET_PRO_INTENT', plan: 'monthly999' }, {});
check('pro intent rejects unknown plan', badIntent.ok === false, JSON.stringify(badIntent));
const intent = await bg.handleMessage({ type: 'CAO_SET_PRO_INTENT', plan: 'lifetime99' }, {});
check('pro intent stores lifetime plan locally', intent.ok && intent.proIntent.plan === 'lifetime99' && intent.proIntent.priceLabel === '¥99 早鸟买断', JSON.stringify(intent));
const intentState = await bg.handleMessage({ type: 'CAO_GET_STATE' }, {});
check('state includes pro intent', intentState.ok && intentState.proIntent && intentState.proIntent.plan === 'lifetime99', JSON.stringify(intentState.proIntent));
const clearedIntent = await bg.handleMessage({ type: 'CAO_CLEAR_PRO_INTENT' }, {});
const clearedState = await bg.handleMessage({ type: 'CAO_GET_STATE' }, {});
check('pro intent can be cleared', clearedIntent.ok && clearedState.proIntent === null, JSON.stringify(clearedState.proIntent));

/* ---------- 6. Adapter self-diagnostics ---------- */
const dsDiag = dsAdapters.diagnose(ds, dsDom.window.document);
check('deepseek diagnose summary fields',
  dsDiag.site === 'deepseek' &&
  dsDiag.onConversation === true &&
  dsDiag.listCount === 3 &&
  dsDiag.messageCount === 3 &&
  dsDiag.needsUpdate === false &&
  dsDiag.pathname === '/a/chat/s/conv-aaa111',
  JSON.stringify(dsDiag));
check('deepseek diagnose selector counts',
  dsDiag.selectors.listAnchors === 3 &&
  dsDiag.selectors.fallbackListItems === 0 &&
  dsDiag.selectors.messageNodes === 3 &&
  dsDiag.selectors.assistantMarkers === 1 &&
  dsDiag.selectors.userMarkers === 2 &&
  dsDiag.selectors.thinkContent === 1 &&
  dsDiag.selectors.titleElements === 0,
  JSON.stringify(dsDiag.selectors));
const dsDiagJson = JSON.stringify(dsDiag);
const dsForbidden = [
  '正则表达式问题', '南京旅行计划', '论文提纲讨论',
  '帮我写一个匹配手机号的正则表达式', '思考过程不应进入导出',
  '可以使用下面的', '^1[3-9]\\d{9}$', '谢谢，再帮我看看邮箱格式', '运营商'
];
check('deepseek diagnose excludes message body and titles',
  dsForbidden.every(s => !dsDiagJson.includes(s)),
  dsDiagJson);

const kimiDiag = kimiAdapters.diagnose(kimi, kimiDom.window.document);
check('kimi diagnose summary fields',
  kimiDiag.site === 'kimi' &&
  kimiDiag.onConversation === true &&
  kimiDiag.listCount === 2 &&
  kimiDiag.messageCount === 2 &&
  kimiDiag.needsUpdate === false &&
  kimiDiag.pathname === '/chat/kimi-001',
  JSON.stringify(kimiDiag));
check('kimi diagnose selector counts',
  kimiDiag.selectors.listAnchors === 3 &&
  kimiDiag.selectors.fallbackListItems === 0 &&
  kimiDiag.selectors.messageNodes === 2 &&
  kimiDiag.selectors.assistantMarkers === 1 &&
  kimiDiag.selectors.userMarkers === 1 &&
  kimiDiag.selectors.thinkContent === 0 &&
  kimiDiag.selectors.titleElements === 0,
  JSON.stringify(kimiDiag.selectors));
const kimiDiagJson = JSON.stringify(kimiDiag);
const kimiForbidden = [
  '季度报告提纲', '英文邮件润色', '全部历史',
  '帮我列一个季度报告提纲', '业务概览', '先讲结论，再讲数据。', '报告模板'
];
check('kimi diagnose excludes message body and titles',
  kimiForbidden.every(s => !kimiDiagJson.includes(s)),
  kimiDiagJson);

const titleDom = new JSDOM('<!DOCTYPE html><html><head><title>机密标题 - DeepSeek</title></head><body><header><span class="chat-title">机密项目标题</span></header></body></html>', { url: 'https://chat.deepseek.com/a/chat/s/conv-secret', runScripts: 'outside-only' });
loadIntoWindow(titleDom.window, 'src/markdown.js');
loadIntoWindow(titleDom.window, 'src/adapters.js');
const titleDiag = titleDom.window.CAO_adapters.diagnose(titleDom.window.CAO_adapters.adapterForHost('chat.deepseek.com'), titleDom.window.document);
check('diagnose counts titleElements without leaking title text',
  titleDiag.selectors.titleElements === 1 && !JSON.stringify(titleDiag).includes('机密'),
  JSON.stringify(titleDiag));

const emptyDiag = emptyDom.window.CAO_adapters.diagnose(emptyDom.window.CAO_adapters.adapterForHost('chat.deepseek.com'), emptyDom.window.document);
check('empty page diagnose reports needsUpdate and zero hits',
  emptyDiag.needsUpdate === true &&
  emptyDiag.onConversation === false &&
  emptyDiag.listCount === 0 &&
  emptyDiag.messageCount === 0 &&
  Object.values(emptyDiag.selectors).every(n => n === 0),
  JSON.stringify(emptyDiag));

/* ---------- 7. Content script & background CAO_DIAGNOSE ---------- */
const contentDom = new JSDOM(dsHtml, { url: 'https://chat.deepseek.com/a/chat/s/conv-aaa111', runScripts: 'outside-only' });
let contentListener = null;
contentDom.window.chrome = {
  runtime: {
    sendMessage(_msg, cb) { if (cb) cb(); },
    onMessage: { addListener(fn) { contentListener = fn; } },
    lastError: null
  }
};
loadIntoWindow(contentDom.window, 'src/markdown.js');
loadIntoWindow(contentDom.window, 'src/adapters.js');
loadIntoWindow(contentDom.window, 'src/content.js');
let diagResp = null;
contentListener({ type: 'CAO_DIAGNOSE' }, {}, resp => { diagResp = resp; });
check('content script handles CAO_DIAGNOSE',
  !!diagResp && diagResp.ok === true && diagResp.diagnosis.site === 'deepseek' && diagResp.diagnosis.selectors.thinkContent === 1,
  JSON.stringify(diagResp));
let extractResp = null;
contentListener({ type: 'CAO_EXTRACT_CURRENT' }, {}, resp => { extractResp = resp; });
check('content script CAO_EXTRACT_CURRENT unaffected',
  !!extractResp && extractResp.ok === true && extractResp.messageCount === 3,
  JSON.stringify(extractResp && { ok: extractResp.ok, messageCount: extractResp.messageCount }));
contentDom.window.close();

const noTabDiag = await bg.handleMessage({ type: 'CAO_DIAGNOSE' }, {});
check('background CAO_DIAGNOSE reports Chinese error when no tab available',
  noTabDiag.ok === false && /DeepSeek|Kimi/.test(noTabDiag.error || ''),
  JSON.stringify(noTabDiag));

/* ---------- 8. Sidepanel copy diagnostics button ---------- */
const sidepanelHtml = readFileSync(join(ext, 'sidepanel.html'), 'utf8');
const spDom = new JSDOM(sidepanelHtml, { url: 'chrome-extension://test/sidepanel.html', runScripts: 'outside-only' });
let copiedReport = '';
let mockDiagResp = { ok: true, diagnosis: dsDiag };
let mockProIntent = null;
spDom.window.navigator.clipboard = {
  writeText(txt) { copiedReport = txt; return Promise.resolve(); }
};
spDom.window.chrome = {
  runtime: {
    lastError: null,
    sendMessage(msg, cb) {
      if (msg.type === 'CAO_GET_STATE') {
        cb({ ok: true, folders: [], assignments: {}, pins: {}, statuses: {}, proIntent: mockProIntent, conversations: [] });
      } else if (msg.type === 'CAO_DIAGNOSE') {
        cb(mockDiagResp);
      } else if (msg.type === 'CAO_SET_PRO_INTENT') {
        const plans = {
          annual39: { plan: 'annual39', planName: '年付', priceLabel: '¥39/年' },
          lifetime99: { plan: 'lifetime99', planName: '早鸟买断', priceLabel: '¥99 早鸟买断' }
        };
        mockProIntent = { ...plans[msg.plan], createdAt: 1795923600000, updatedAt: 1795923600000, source: 'sidepanel' };
        cb({ ok: true, proIntent: mockProIntent });
      } else if (msg.type === 'CAO_CLEAR_PRO_INTENT') {
        mockProIntent = null;
        cb({ ok: true, proIntent: null });
      } else {
        cb({ ok: true });
      }
    }
  },
  storage: { onChanged: { addListener() {} } },
  downloads: { download() {} },
  tabs: { create() {} }
};
loadIntoWindow(spDom.window, 'src/markdown.js');
loadIntoWindow(spDom.window, 'sidepanel.js');
const copyBtn = spDom.window.document.getElementById('copyDiagnoseBtn');
check('sidepanel has copyDiagnoseBtn', !!copyBtn && copyBtn.textContent.includes('复制诊断信息'));
copyBtn.click();
await new Promise(r => setTimeout(r, 20));
check('sidepanel copies plain-text diagnostic report',
  copiedReport.includes('DeepSeek (deepseek)') &&
  copiedReport.includes('/a/chat/s/conv-aaa111') &&
  copiedReport.includes('listAnchors): 3') &&
  copiedReport.includes('thinkContent): 1') &&
  copiedReport.includes('适配器状态') &&
  copiedReport.includes('时间') &&
  dsForbidden.every(s => !copiedReport.includes(s)),
  copiedReport);
mockDiagResp = { ok: false, error: '未检测到已打开的 DeepSeek/Kimi 页面' };
copyBtn.click();
await new Promise(r => setTimeout(r, 20));
check('sidepanel shows Chinese toast on diagnose failure',
  spDom.window.document.getElementById('toast').textContent.includes('DeepSeek/Kimi'),
  spDom.window.document.getElementById('toast').textContent);

const proLifetimeBtn = spDom.window.document.getElementById('proLifetimeBtn');
const copyProIntentBtn = spDom.window.document.getElementById('copyProIntentBtn');
const clearProIntentBtn = spDom.window.document.getElementById('clearProIntentBtn');
check('sidepanel has pro intent validation controls',
  !!proLifetimeBtn && !!copyProIntentBtn && !!clearProIntentBtn &&
  spDom.window.document.body.textContent.includes('Pro 尚未收费') &&
  spDom.window.document.body.textContent.includes('¥39/年') &&
  spDom.window.document.body.textContent.includes('¥99 早鸟买断'));
proLifetimeBtn.click();
await new Promise(r => setTimeout(r, 20));
check('sidepanel records pro intent selection',
  spDom.window.document.getElementById('proIntentStatus').textContent.includes('¥99 早鸟买断') &&
  proLifetimeBtn.classList.contains('selected') &&
  copyProIntentBtn.disabled === false,
  spDom.window.document.getElementById('proIntentStatus').textContent);
copiedReport = '';
copyProIntentBtn.click();
await new Promise(r => setTimeout(r, 20));
check('sidepanel copies pro intent report without conversation data',
  copiedReport.includes('Pro 付费意向') &&
  copiedReport.includes('¥99 早鸟买断') &&
  copiedReport.includes('当前版本尚未收费') &&
  dsForbidden.every(s => !copiedReport.includes(s)) &&
  kimiForbidden.every(s => !copiedReport.includes(s)),
  copiedReport);
clearProIntentBtn.click();
await new Promise(r => setTimeout(r, 20));
check('sidepanel clears pro intent',
  spDom.window.document.getElementById('proIntentStatus').textContent.includes('尚未记录付费意向') &&
  copyProIntentBtn.disabled === true,
  spDom.window.document.getElementById('proIntentStatus').textContent);
spDom.window.close();

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
