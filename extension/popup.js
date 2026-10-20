/** popup.js — 扩展的小窗口：配对、授权/取消授权标签页、看连接状态。 */
const $ = (id) => document.getElementById(id);

function dot(state) {
  const el = $('dot');
  el.className = 'dot ' + (state === 'on' ? 'on' : state === 'off' ? 'off' : '');
}

async function status() {
  const s = await chrome.runtime.sendMessage({ op: 'status' });
  if (!s || s.ok === false) {
    $('status').textContent = '读不到后台状态：' + ((s && s.error) || '未知');
    dot('off');
    return null;
  }
  dot(s.connected ? 'on' : 'off');
  $('status').textContent = s.connected
    ? `已连上中继（端口 ${s.port}）· 授权 ${s.tabs.length} 个标签页`
    : s.hasToken
      ? `还没连上中继（端口 ${s.port}）——它没开？点一下「配对并连接」重试`
      : '还没配对：先点「配对并连接」';
  $('err').textContent = s.lastError || '';
  renderTabs(s.tabs || []);
  return s;
}

function renderTabs(tabs) {
  const box = $('tabs');
  box.innerHTML = '';
  if (!tabs.length) {
    box.innerHTML = '<div class="muted">还没有授权任何标签页。</div>';
    return;
  }
  const ul = document.createElement('ul');
  for (const t of tabs) {
    const li = document.createElement('li');
    const div = document.createElement('div');
    div.className = 't';
    div.textContent = t.title || '(无标题)';
    const u = document.createElement('div');
    u.className = 'u';
    u.textContent = t.url || '';
    const btn = document.createElement('button');
    btn.textContent = '收回';
    btn.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ op: 'auth', tabId: t.id, remove: true });
      status();
    });
    li.appendChild(div);
    li.appendChild(u);
    li.appendChild(btn);
    ul.appendChild(li);
  }
  box.appendChild(ul);
}

$('pair').addEventListener('click', async () => {
  const port = Number($('port').value) || 9334;
  const r = await chrome.runtime.sendMessage({ op: 'pair', port });
  if (!r || r.ok === false) {
    $('err').textContent = (r && r.error) || '配对失败：中继没在跑？';
  }
  await chrome.storage.local.set({ port });
  setTimeout(status, 300);
});

$('add').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) {
    $('err').textContent = '拿不到当前标签页';
    return;
  }
  const r = await chrome.runtime.sendMessage({ op: 'auth', tabId: tab.id });
  if (!r || r.ok === false) $('err').textContent = (r && r.error) || '授权失败';
  status();
});

(async () => {
  const s = await chrome.storage.local.get(['port']);
  if (s.port) $('port').value = s.port;
  status();
})();
