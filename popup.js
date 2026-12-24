/**
 * popup：当前窗口标签页列表 + 单个休眠/唤醒开关 + 批量操作。
 * 所有状态都向 background 查询（SW 无常驻内存），popup 打开即刷新一次。
 * 文案统一走 chrome.i18n.getMessage，语言跟随 Chrome 浏览器设置。
 */
'use strict';

const msg = chrome.i18n.getMessage;
const listEl = document.getElementById('tabList');
const sleepAllBtn = document.getElementById('sleepAll');
const wakeAllBtn = document.getElementById('wakeAll');
const wakeScope = document.getElementById('wakeScope');

let currentWindowId = null;

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

async function refresh() {
  const win = await chrome.windows.getCurrent();
  currentWindowId = win.id;
  const res = await send({ type: 'popup-get-tabs', windowId: currentWindowId });
  render(res && res.tabs ? res.tabs : []);
}

function render(tabs) {
  listEl.textContent = '';
  if (!tabs.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = msg('emptyTabs');
    listEl.appendChild(li);
    return;
  }
  for (const t of tabs) {
    listEl.appendChild(buildRow(t));
  }
}

function buildRow(t) {
  const li = document.createElement('li');
  li.className = 'tab-row';
  if (t.discarded) li.classList.add('sleeping');
  if (!t.canToggle) li.classList.add('blocked');

  const icon = document.createElement('img');
  icon.className = 'favicon';
  icon.src = t.favIconUrl || 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#ddd"/></svg>'
  );
  icon.alt = '';
  icon.addEventListener('error', () => { icon.src = ''; });

  const meta = document.createElement('div');
  meta.className = 'meta';
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = t.title;
  const url = document.createElement('div');
  url.className = 'url';
  url.textContent = t.url;
  url.title = t.url;
  meta.appendChild(title);
  meta.appendChild(url);

  const badges = document.createElement('div');
  badges.className = 'badges';
  if (t.discarded) badges.appendChild(badge(msg('badgeSleeping')));
  if (t.audible) badges.appendChild(badge(msg('badgeAudio')));
  if (t.pinned) badges.appendChild(badge(msg('badgePinned')));
  if (t.active) badges.appendChild(badge(msg('badgeActive')));
  if (t.whitelisted) badges.appendChild(badge(msg('badgeWhitelist'), 'whitelist'));

  // 开关：checked = 已休眠（唤醒方向）
  const label = document.createElement('label');
  label.className = 'switch';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = t.discarded;
  // 已休眠的 tab 允许唤醒（不受 canToggle 限制）；未休眠的按禁用规则置灰
  input.disabled = !t.discarded && !t.canToggle;
  input.title = t.discarded ? msg('tipWakeTab') : (t.reason || msg('tipSleepTab'));
  input.addEventListener('change', async () => {
    input.disabled = true;
    if (input.checked) await send({ type: 'popup-sleep-tab', tabId: t.id });
    else await send({ type: 'popup-wake-tab', tabId: t.id });
    refresh();
  });
  const slider = document.createElement('span');
  slider.className = 'slider';
  label.appendChild(input);
  label.appendChild(slider);

  li.appendChild(icon);
  li.appendChild(meta);
  li.appendChild(badges);
  li.appendChild(label);

  // 置灰时给出原因说明
  if (input.disabled && t.reason) {
    const reason = document.createElement('span');
    reason.className = 'reason';
    reason.textContent = t.reason;
    li.appendChild(reason);
  }
  return li;
}

function badge(text, cls) {
  const b = document.createElement('span');
  b.className = 'badge' + (cls ? ' ' + cls : '');
  b.textContent = text;
  return b;
}

sleepAllBtn.addEventListener('click', async () => {
  sleepAllBtn.disabled = true;
  await send({ type: 'popup-sleep-all', windowId: currentWindowId });
  await refresh();
  sleepAllBtn.disabled = false;
});

wakeAllBtn.addEventListener('click', async () => {
  wakeAllBtn.disabled = true;
  const windowId = wakeScope.value === 'current' ? currentWindowId : null;
  await send({ type: 'popup-wake-all', windowId });
  await refresh();
  wakeAllBtn.disabled = false;
});

refresh();
