/**
 * TabNap content script —— 由 background 按需注入（chrome.scripting.executeScript），
 * 不在 manifest 中全局声明，避免在所有页面上常驻运行。
 *
 * 注入后向 background 领取任务：
 *  - capture：采集页面状态（滚动位置/表单草稿/视频进度）并回传，随后 tab 会被 discard
 *  - restore：应用快照，恢复滚动位置与表单草稿
 *
 * 已知限制（见 README）：
 *  - 表单按"字段在 document 中的顺序 + id/name 校验"定位，DOM 动态变化的页面可能错位
 *  - 密码框（input[type=password]）一律不采集
 *  - 不采集 sessionStorage/localStorage/IndexedDB，这些由页面自身管理
 *  - SPA 页面加载完成时数据往往还未渲染，因此做了多次重试，但无法保证完全恢复
 */
(function () {
  'use strict';

  // 同一页面会话可能被注入多次（先恢复、后采集），不做防重入：
  // 每次注入都重新向 background 领取任务，无任务时静默退出

  // 不采集的 input 类型：密码、隐藏域、文件、各类按钮
  var SKIP_INPUT_TYPES = ['password', 'hidden', 'file', 'submit', 'button', 'reset', 'image'];

  chrome.runtime.sendMessage({ type: 'tabnap-get-task' }, function (task) {
    if (chrome.runtime.lastError || !task) return;
    if (task.op === 'capture') {
      chrome.runtime.sendMessage({ type: 'tabnap-capture', data: capture() });
    } else if (task.op === 'restore' && task.snapshot) {
      restoreWithRetry(task.snapshot);
    }
  });

  // -------------------------------------------------------------------------
  // 采集
  // -------------------------------------------------------------------------

  function capture() {
    return {
      url: location.href, // 含 hash，供唤醒后精确匹配
      scroll: captureScroll(),
      forms: captureForms(),
      videos: captureVideos(),
    };
  }

  function captureScroll() {
    // 常规文档滚动
    if (window.scrollY > 0 || window.scrollX > 0) {
      return { target: 'window', x: window.scrollX, y: window.scrollY };
    }
    // 部分站点把正文放在内部滚动容器里，找滚动距离最大的那个元素
    var best = null;
    var nodes = document.querySelectorAll('body *');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.scrollTop > 0 && el.scrollHeight - el.clientHeight > 100) {
        if (!best || el.scrollTop > best.scrollTop) best = el;
      }
    }
    if (best) {
      return { target: 'element', path: cssPath(best), x: best.scrollLeft, y: best.scrollTop };
    }
    return { target: 'window', x: 0, y: 0 };
  }

  /** 生成稳定的 nth-child 路径，供恢复时重新定位滚动容器 */
  function cssPath(el) {
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.body && parts.length < 12) {
      var parent = node.parentElement;
      if (!parent) break;
      var index = Array.prototype.indexOf.call(parent.children, node) + 1;
      parts.unshift(node.tagName.toLowerCase() + ':nth-of-type(' + index + ')');
      node = parent;
    }
    return 'body>' + parts.join('>');
  }

  function captureForms() {
    var out = [];
    var fields = document.querySelectorAll('input, textarea, select');
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      var type = (el.type || '').toLowerCase();
      var tag = el.tagName.toLowerCase();
      if (tag === 'input' && SKIP_INPUT_TYPES.indexOf(type) !== -1) continue;

      var entry = {
        i: i, // 字段在文档顺序中的下标，恢复时按同一查询顺序对位
        tag: tag,
        type: type,
        id: el.id || null,
        name: el.getAttribute('name'),
      };
      if (type === 'checkbox' || type === 'radio') {
        if (!el.checked) continue; // 只记录被勾选的
        entry.checked = true;
      } else {
        if (el.value === '' || el.value == null) continue; // 空值不记录
        entry.value = String(el.value);
      }
      out.push(entry);
    }
    return out;
  }

  function captureVideos() {
    var out = [];
    var videos = document.querySelectorAll('video');
    for (var i = 0; i < videos.length; i++) {
      var v = videos[i];
      if (!isFinite(v.currentTime) || v.currentTime <= 0) continue;
      out.push({
        i: i,
        src: v.currentSrc || v.src || null,
        time: v.currentTime,
        paused: v.paused,
      });
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // 恢复
  // -------------------------------------------------------------------------

  /**
   * SPA 在 load 完成时可能还没渲染出目标 DOM，做三轮重试；
   * 首轮就向 background 确认收到，避免恢复流程被卡住。
   */
  function restoreWithRetry(snapshot) {
    var attempts = 0;
    function run() {
      // URL 已变（页面又跳转了）就不再强行恢复
      if (location.href.split('#')[0] !== snapshot.url.split('#')[0]) return;
      applySnapshot(snapshot);
      attempts++;
      if (attempts <= 2) setTimeout(run, attempts === 1 ? 1500 : 3000);
    }
    run();
    chrome.runtime.sendMessage({ type: 'tabnap-restored' });
  }

  function applySnapshot(snapshot) {
    restoreForms(snapshot.forms);
    restoreScroll(snapshot.scroll);
    restoreVideos(snapshot.videos);
  }

  function fireEvents(el) {
    // 让页面自身脚本（校验、联动、计数）感知到值的变化
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function restoreForms(entries) {
    if (!entries || !entries.length) return;
    var fields = document.querySelectorAll('input, textarea, select');
    for (var k = 0; k < entries.length; k++) {
      var e = entries[k];
      var el = fields[e.i];
      if (!el) continue;
      // 对位校验：tag 必须一致；id/name 至少一个对得上，防止 DOM 变化后填错字段
      if (el.tagName.toLowerCase() !== e.tag) continue;
      var nameMatched = e.name != null && el.getAttribute('name') === e.name;
      var idMatched = e.id != null && el.id === e.id;
      if (!nameMatched && !idMatched) continue;

      var type = (el.type || '').toLowerCase();
      if (type === 'checkbox' || type === 'radio') {
        if (!el.checked) {
          el.checked = true;
          fireEvents(el);
        }
      } else if (el.value !== e.value) {
        el.value = e.value;
        fireEvents(el);
      }
    }
  }

  function restoreScroll(scroll) {
    if (!scroll) return;
    if (scroll.target === 'window') {
      window.scrollTo({ left: scroll.x, top: scroll.y });
      return;
    }
    try {
      var el = document.querySelector(scroll.path);
      if (el) el.scrollTo({ left: scroll.x, top: scroll.y });
    } catch (err) {
      // 选择器失效（DOM 重构），放弃元素级滚动恢复
    }
  }

  function restoreVideos(videos) {
    if (!videos || !videos.length) return;
    var nodes = document.querySelectorAll('video');
    for (var k = 0; k < videos.length; k++) {
      var rec = videos[k];
      var v = nodes[rec.i];
      if (!v) continue;
      // src 对不上说明不是同一个视频，跳过避免串播
      if (rec.src && (v.currentSrc || v.src) && (v.currentSrc || v.src) !== rec.src) continue;
      var seek = function (video, time, paused) {
        if (isFinite(video.duration) && video.readyState >= 1) {
          try { video.currentTime = Math.min(time, video.duration); } catch (err) { /* 忽略 */ }
        } else {
          video.addEventListener('loadedmetadata', function () {
            try { video.currentTime = time; } catch (err) { /* 忽略 */ }
          }, { once: true });
        }
        // 休眠时若处于暂停，恢复后保持暂停，不主动播放（浏览器自动播放策略）
      };
      seek(v, rec.time, rec.paused);
    }
  }
})();
