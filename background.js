/**
 * TabNap service worker (Manifest V3)
 *
 * 职责：
 *  - popup 的 tab 列表查询、单 tab 休眠/唤醒、批量休眠/唤醒
 *  - 休眠前通过按需注入 content.js 采集页面快照（滚动位置/表单草稿/视频进度）
 *  - 快照存 chrome.storage.session（仅本机，浏览器会话期间有效，关闭浏览器即清空）
 *  - 页面重新加载完成后，按 tabId 或 URL 匹配快照并注入 content.js 执行恢复
 *
 * MV3 限制说明：
 *  - service worker 会被随时回收，因此所有需要跨事件存活的状态
 *    （待恢复映射、快照）都放在 chrome.storage.session，而非内存变量。
 *  - 内存中的 pendingCaptures 只在一次"采集->discard"的短事务内使用，
 *    content script 的消息往返会保持 SW 存活，可接受。
 *  - Chrome 不提供 per-tab 内存占用 API（chrome.processes 在 MV3 不可用），
 *    因此 UI 中不展示"节省了多少 MB"这类无法验证的数字。
 */
'use strict';

const SNAP_PREFIX = 'snap:';          // storage.session 中快照的 key 前缀，snap:<tabId>
const PENDING_RESTORE_KEY = 'pendingRestore'; // tabId -> 快照所属 tabId 的映射
const CAPTURE_TIMEOUT_MS = 3000;      // 采集等待上限，超时则放弃快照直接 discard
const SNAPSHOT_TTL_MS = 24 * 3600 * 1000; // 快照最长保留 24 小时（供关闭后按 URL 重开恢复）

/** 等待 content.js 回传采集结果的请求：tabId -> { resolve, timer } */
const pendingCaptures = new Map();

// ---------------------------------------------------------------------------
// 安装 / 定时清理
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  // 用 chrome.alarms 做快照 GC（不依赖 SW 常驻内存的 setInterval）
  chrome.alarms.create('tabnap-gc', { periodInMinutes: 60 });
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'tabnap-gc') return;
  const all = await chrome.storage.session.get(null);
  const openTabIds = new Set((await chrome.tabs.query({})).map((t) => t.id));
  const now = Date.now();
  const stale = [];
  for (const key of Object.keys(all)) {
    if (!key.startsWith(SNAP_PREFIX)) continue;
    const snap = all[key];
    const tabGone = snap.tabId == null || !openTabIds.has(snap.tabId);
    // tab 仍打开（可能长期休眠）的快照保留；tab 已关闭的按 URL 兜底保留 TTL 时长
    if (tabGone && now - snap.ts > SNAPSHOT_TTL_MS) stale.push(key);
  }
  if (stale.length) await chrome.storage.session.remove(stale);
});

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

async function getWhitelist() {
  const { whitelist = [] } = await chrome.storage.local.get('whitelist');
  return whitelist.map((d) => String(d).trim().toLowerCase()).filter(Boolean);
}

function isWhitelisted(url, list) {
  try {
    const host = new URL(url).hostname;
    return list.some((d) => host === d || host.endsWith('.' + d));
  } catch {
    return false;
  }
}

/** 判断 tab 是否允许休眠，返回禁止原因（null 表示允许）。文案经 chrome.i18n 本地化，自动跟随浏览器语言 */
function sleepBlockReason(tab, whitelist) {
  if (tab.active) return chrome.i18n.getMessage('reasonActive');
  if (tab.audible) return chrome.i18n.getMessage('reasonAudible');
  if (tab.pinned) return chrome.i18n.getMessage('reasonPinned');
  if (tab.discarded) return chrome.i18n.getMessage('reasonDiscarded');
  if (!tab.url || tab.url.startsWith('about:') || tab.url.startsWith('chrome://')) {
    return chrome.i18n.getMessage('reasonInternal');
  }
  if (isWhitelisted(tab.url, whitelist)) return chrome.i18n.getMessage('reasonWhitelist');
  return null;
}

/** 单 tab 手动开关是否可用（白名单不限制手动操作），返回禁用原因或 null */
function manualSleepBlock(tab) {
  if (tab.active) return chrome.i18n.getMessage('reasonActive');
  if (tab.audible) return chrome.i18n.getMessage('reasonAudible');
  if (tab.pinned) return chrome.i18n.getMessage('reasonPinned');
  if (tab.discarded) return null; // 已休眠：允许唤醒
  if (!tab.url || tab.url.startsWith('about:') || tab.url.startsWith('chrome://')) {
    return chrome.i18n.getMessage('reasonInternal');
  }
  return null;
}

/** 该 tab 是否应被"休眠全部"跳过（白名单在批量操作里一律跳过） */
function shouldSkipInBatch(tab, whitelist) {
  if (tab.active || tab.audible || tab.pinned || tab.discarded) return true;
  if (!tab.url || tab.url.startsWith('about:') || tab.url.startsWith('chrome://')) return true;
  return isWhitelisted(tab.url, whitelist);
}

async function getPendingRestoreMap() {
  const data = await chrome.storage.session.get(PENDING_RESTORE_KEY);
  return data[PENDING_RESTORE_KEY] || {};
}

async function setPendingRestoreMap(map) {
  await chrome.storage.session.set({ [PENDING_RESTORE_KEY]: map });
}

/** 按 tabId 精确取快照 */
async function getSnapshotByTabId(tabId) {
  const key = SNAP_PREFIX + tabId;
  const data = await chrome.storage.session.get(key);
  return data[key] || null;
}

/** URL 兜底匹配：tabId 丢失（关闭后重开）时按 URL 找快照，精确 href 优先 */
async function findSnapshotByUrl(url) {
  if (!url) return null;
  const all = await chrome.storage.session.get(null);
  const snaps = Object.keys(all)
    .filter((k) => k.startsWith(SNAP_PREFIX))
    .map((k) => all[k])
    .sort((a, b) => b.ts - a.ts);
  let pathMatch = null;
  for (const snap of snaps) {
    if (snap.url === url) return snap; // 含 hash 的精确匹配最优
    if (!pathMatch) {
      try {
        const a = new URL(snap.url);
        const b = new URL(url);
        if (a.origin === b.origin && a.pathname === b.pathname && a.search === b.search) {
          pathMatch = snap;
        }
      } catch { /* 忽略非法 URL */ }
    }
  }
  return pathMatch;
}

// ---------------------------------------------------------------------------
// 休眠（采集快照 -> discard）
// ---------------------------------------------------------------------------

/** 向目标 tab 注入 content.js 并等待其回传快照；失败/超时返回 null */
function requestCapture(tabId) {
  return new Promise((resolve) => {
    const done = (value) => {
      const p = pendingCaptures.get(tabId);
      if (p) {
        clearTimeout(p.timer);
        pendingCaptures.delete(tabId);
      }
      resolve(value);
    };
    const timer = setTimeout(() => done(null), CAPTURE_TIMEOUT_MS);
    pendingCaptures.set(tabId, { resolve: done, timer });
    // 受限页面（chrome:// 等）会直接抛错，静默降级为"无快照休眠"
    chrome.scripting
      .executeScript({ target: { tabId }, files: ['content.js'] })
      .catch(() => done(null));
  });
}

async function sleepTab(tab) {
  const snapshot = await requestCapture(tab.id);
  if (snapshot) {
    await chrome.storage.session.set({
      [SNAP_PREFIX + tab.id]: { ...snapshot, tabId: tab.id, ts: Date.now() },
    });
  }
  try {
    await chrome.tabs.discard(tab.id);
    return true;
  } catch {
    return false;
  }
}

async function sleepAll(windowId) {
  const whitelist = await getWhitelist();
  const tabs = await chrome.tabs.query({ windowId });
  let slept = 0;
  let skipped = 0;
  for (const tab of tabs) {
    if (shouldSkipInBatch(tab, whitelist)) {
      skipped++;
      continue;
    }
    if (await sleepTab(tab)) slept++;
    else skipped++;
  }
  return { slept, skipped };
}

// ---------------------------------------------------------------------------
// 唤醒（reload + 登记待恢复）
// ---------------------------------------------------------------------------

async function wakeTab(tab, whitelist) {
  // 先登记"该 tab 加载完成后需要恢复"，再 reload，避免竞态
  const map = await getPendingRestoreMap();
  if (map[tab.id] == null) {
    let snap = await getSnapshotByTabId(tab.id);
    if (!snap) snap = await findSnapshotByUrl(tab.url); // URL 兜底（跨 tab 重开场景）
    if (snap) map[tab.id] = snap.tabId;
  }
  await setPendingRestoreMap(map);
  try {
    // 对 discarded tab，reload 即为唤醒；未休眠的 tab 点开关也执行重新加载
    await chrome.tabs.reload(tab.id);
    return true;
  } catch {
    return false;
  }
}

async function wakeAll(windowId) {
  const query = windowId == null ? { discarded: true } : { windowId, discarded: true };
  const tabs = await chrome.tabs.query(query);
  const whitelist = await getWhitelist();
  let woken = 0;
  for (const tab of tabs) {
    if (await wakeTab(tab, whitelist)) woken++;
  }
  return { woken, total: tabs.length };
}

// ---------------------------------------------------------------------------
// 恢复：页面加载完成后注入 content.js，由其领取恢复任务
// ---------------------------------------------------------------------------

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;

  const map = await getPendingRestoreMap();
  if (map[tabId] == null) {
    // 未经过"唤醒"入口（例如用户自己刷新/重开了某个曾休眠的页面）：按 URL 兜底
    const snap = await findSnapshotByUrl(tab.url);
    if (!snap) return;
    map[tabId] = snap.tabId;
    await setPendingRestoreMap(map);
  }

  // 唤醒后页面已重新加载，注入 content.js；它会主动向 SW 领取 restore 任务
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch {
    // 注入失败（页面跳到受限 URL 等）：清掉登记，避免残留
    delete map[tabId];
    await setPendingRestoreMap(map);
  }
});

async function clearPendingRestore(tabId) {
  const map = await getPendingRestoreMap();
  const snapTabId = map[tabId];
  delete map[tabId];
  await setPendingRestoreMap(map);
  if (snapTabId != null) {
    // 快照已被消费，删除以免后续同 URL 导航重复恢复过期状态
    await chrome.storage.session.remove(SNAP_PREFIX + snapTabId);
  }
}

// ---------------------------------------------------------------------------
// 消息路由
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // ---- content script 消息 ----
  if (sender.tab && sender.tab.id != null) {
    const tabId = sender.tab.id;
    if (msg.type === 'tabnap-get-task') {
      routeGetTask(tabId).then(sendResponse);
      return true; // 异步应答
    }
    if (msg.type === 'tabnap-capture') {
      const p = pendingCaptures.get(tabId);
      if (p) p.resolve(msg.data); // 交给 sleepTab 的等待方
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'tabnap-restored') {
      clearPendingRestore(tabId).then(() => sendResponse({ ok: true }));
      return true;
    }
    return;
  }

  // ---- popup / options 消息 ----
  (async () => {
    switch (msg.type) {
      case 'popup-get-tabs': {
        const { windowId } = msg;
        const whitelist = await getWhitelist();
        const tabs = await chrome.tabs.query({ windowId });
        return {
          tabs: tabs.map((t) => {
            // 白名单只限制"自动/批量"休眠，手动开关仍可用
            const manualBlock = manualSleepBlock(t);
            return {
              id: t.id,
              title: t.title || chrome.i18n.getMessage('tabNoTitle'),
              url: t.url || '',
              favIconUrl: t.favIconUrl || null,
              active: !!t.active,
              audible: !!t.audible,
              pinned: !!t.pinned,
              discarded: !!t.discarded,
              whitelisted: isWhitelisted(t.url, whitelist),
              canToggle: manualBlock === null,
              reason: manualBlock,
              batchBlockedReason: sleepBlockReason(t, whitelist),
            };
          }),
        };
      }
      case 'popup-sleep-tab': {
        const tab = await chrome.tabs.get(msg.tabId);
        return { ok: await sleepTab(tab) };
      }
      case 'popup-wake-tab': {
        const tab = await chrome.tabs.get(msg.tabId);
        const whitelist = await getWhitelist();
        return { ok: await wakeTab(tab, whitelist) };
      }
      case 'popup-sleep-all': {
        return await sleepAll(msg.windowId);
      }
      case 'popup-wake-all': {
        return await wakeAll(msg.windowId);
      }
      default:
        return { ok: false, error: 'unknown message' };
    }
  })().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
  return true; // 异步应答
});

/** content.js 注入后询问本 tab 的任务：采集 or 恢复 or 无事可做 */
async function routeGetTask(tabId) {
  if (pendingCaptures.has(tabId)) return { op: 'capture' };
  const map = await getPendingRestoreMap();
  const snapTabId = map[tabId];
  if (snapTabId != null) {
    const snap = await getSnapshotByTabId(snapTabId);
    if (snap) return { op: 'restore', snapshot: snap };
    delete map[tabId];
    await setPendingRestoreMap(map);
  }
  return { op: 'none' };
}
