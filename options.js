/** options 页：白名单读写，存 chrome.storage.local（仅本机，跨会话保留配置） */
'use strict';

const textarea = document.getElementById('whitelist');
const saveBtn = document.getElementById('save');
const statusEl = document.getElementById('status');

async function load() {
  const { whitelist = [] } = await chrome.storage.local.get('whitelist');
  textarea.value = whitelist.join('\n');
}

saveBtn.addEventListener('click', async () => {
  const lines = textarea.value
    .split('\n')
    .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter(Boolean);
  // 去重后写入
  const unique = [...new Set(lines)];
  await chrome.storage.local.set({ whitelist: unique });
  textarea.value = unique.join('\n');
  statusEl.textContent = '已保存';
  setTimeout(() => { statusEl.textContent = ''; }, 1500);
});

load();
