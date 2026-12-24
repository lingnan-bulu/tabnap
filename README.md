# TabNap — 标签页手动休眠控制（Manifest V3）

手动休眠/唤醒单个标签页以降低内存占用，休眠前记录页面状态（滚动位置、表单草稿、视频进度），唤醒后尽量恢复。全程本地运行，无任何网络请求、不上传数据、不依赖 AI 模型。

## 安装

无需构建打包，源码即最终形态：

1. 地址栏打开 `chrome://extensions` 回车。
2. 打开右上角「开发者模式」开关。
3. 点击左上角「加载已解压的扩展程序」，在文件选择器中选中本目录（含 `manifest.json` 的**文件夹本身**，不能把文件夹拖进浏览器窗口）。
4. 加载时会弹出权限确认（"读取和更改所有网站上的所有数据"），点「保留权限」即可——扩展只在休眠/唤醒两个时刻按需注入脚本，原因见下文权限表。
5. 工具栏点拼图图标，可将 TabNap 固定方便使用。

修改代码后，回到 `chrome://extensions` 点扩展卡片上的刷新图标 ⟳ 生效；已打开的网页需刷新一次。

## 使用方法

### 休眠 / 唤醒单个标签页

1. 点工具栏的 TabNap 图标，popup 会列出**当前窗口**所有标签页（favicon、标题、URL、状态徽标）。
2. 每行右侧一个开关：**打开 = 休眠**（页面被 Chrome 原生 discard，渲染进程释放），**关闭 = 唤醒**（重新加载页面）。
3. 休眠前自动记录页面状态，唤醒后自动恢复：
   - 滚动位置（含正文放在内部滚动容器里的站点）
   - 表单草稿（input / textarea / select，密码框除外）
   - 视频播放进度（下次加载后 seek 到原位置，不自动播放）
4. 已休眠的 tab 在浏览器里显示为灰色 + 刷新图标。**直接点击该 tab 唤醒也会恢复**——扩展按 URL 匹配快照，不必经过 popup。

### 批量操作

- **休眠全部**：休眠当前窗口所有符合条件的 tab。当前活跃 tab、正在播放音频的 tab、固定 tab、白名单域名 tab 一律跳过。
- **唤醒全部**：旁边下拉框可选「当前窗口 / 所有窗口」，恢复所有已休眠 tab。

### 白名单

1. popup 右上角「设置」进入选项页（或右键扩展图标 → 扩展程序 → 详情 → 扩展程序选项）。
2. 每行填一个域名（如 `github.com`，自动含其子域名），点保存。
3. 白名单只豁免「休眠全部」等批量操作；单个 tab 的手动开关仍然可用。

### 什么情况不可休眠 / 恢复不了

- 当前活跃 tab、播放音频的 tab、固定 tab：popup 中开关置灰并标注原因。
- `chrome://` 设置页、扩展页、应用商店页：无法采集状态，休眠后唤醒就是普通重新加载。
- SPA / 动态渲染页面（React/Vue 应用、无限滚动流）：会尽力重试两轮，但**可能无法完全恢复**滚动与草稿，popup 底部有提示。
- 关闭浏览器后快照清空（数据只存本机内存级存储，不上传、不落盘）。

## 目录结构

```
tabnap/
├── manifest.json    # MV3 清单，权限最小化
├── _locales/
│   ├── zh_CN/       # 中文文案（Chrome 界面语言为中文时自动启用）
│   └── en/          # 英文文案（default_locale，其余语言兜底）
├── background.js    # service worker：tab 状态管理、discard 调度、快照存取、恢复触发
├── popup.html/css/js# 标签页列表 + 单个开关 + 休眠/唤醒全部
├── content.js       # 按需注入：状态采集与恢复（不在 manifest 中全局声明）
├── options.html/css/js # 域名白名单配置
└── README.md
```

## 界面语言（中/英）

语言由 **Chrome 浏览器设置自动决定**，扩展内无需切换开关：

- 机制：标准 `chrome.i18n`——manifest 声明 `default_locale: "en"`，文案放 `_locales/<语言>/messages.json`。
- Chrome 界面语言（`chrome://settings/language` 第一项）为中文 → 自动使用 `zh_CN`；其他任何语言 → 回退英文。
- 覆盖范围：popup、options 页、休眠禁用原因提示、扩展名称与商店描述。`chrome.i18n.getMessage` 在 service worker、popup、options 三处均可调用，动态文案（如"正在播放音频，不可休眠"）同样本地化。
- 改语言后需重新打开 popup 生效；HTML 中的 `__MSG_xxx__` 由 Chrome 在页面加载时自动替换。
- 新增语言：复制 `_locales/en` 目录改语言码（如 `ja`），并在 `chrome.i18n.acceptLanguages` 匹配范围内即可，无需改代码。

## 实现机制速览

- 休眠 = `chrome.tabs.discard(tabId)`，唤醒 = `chrome.tabs.reload(tabId)`，均为 Chrome 原生能力，不自研卸载方案。
- 采集/恢复由 content.js 完成，仅在两个时刻经 `chrome.scripting.executeScript` 按需注入，非常驻 content script。
- 快照以 `snap:<tabId>` 存入 `chrome.storage.session`（key 含 tabId，另存完整 URL）；tab 被关闭后仍可 24 小时内按 URL 兜底匹配（精确 href 含 hash 优先，其次 origin+path），由 `chrome.alarms` 每小时清理过期快照。
- 恢复对 SPA 做 1.5s / 3s 两轮重试；表单回填后派发 `input`/`change` 事件以触发页面自身的校验与联动逻辑。

## 权限说明（最小化）

| 权限 | 用途 |
| --- | --- |
| `tabs` | 读取标题/favicon/audible/discarded 状态，执行 discard/reload |
| `storage` | session 快照 + local 白名单，全部本机 |
| `scripting` | 按需注入 content.js（仅休眠前采集、唤醒后恢复两个时刻运行） |
| `alarms` | 每小时一次的快照 GC（不依赖 SW 常驻内存的定时器） |
| `host_permissions: http/https` | 向**任意**标签页注入采集脚本所必需——`activeTab` 只覆盖 popup 打开时的活跃 tab，无法采集后台 tab |

未申请 `<all_urls>`（file:// 等不注入）、无 `broad permissions`、无远程代码。

## Chrome API 能力边界（未伪造的能力）

1. **无法测量 per-tab 内存**：Chrome 未向扩展暴露 per-tab 内存占用（`chrome.processes` 在 MV3 不可用），因此 UI 中不展示"节省了多少 MB"。休眠效果 = tab 被 `discard` 后释放渲染进程，这一点是 Chrome 原生行为。
2. **SPA 恢复有限**：content script 只能在文档 load 完成时注入，此时 React/Vue 应用可能尚未渲染目标 DOM。已做两轮延时重试，但虚拟列表、无限滚动、路由跳转后的页面无法保证恢复滚动位置与草稿。UI 中已明确提示。
3. **表单按"文档顺序下标 + id/name 校验"对位**：静态页面可靠；DOM 动态增删字段的页面会因校验不匹配而跳过（宁可少恢复，不错位填写）。
4. **不采集**：密码框、隐藏域、文件/按钮类 input、sessionStorage/localStorage/IndexedDB（由页面自身管理）。
5. **受限页面**：`chrome://`、扩展页、Chrome 应用商店等无法注入脚本，此类 tab 休眠时没有快照（直接 discard），唤醒后就是普通重新加载。
6. **快照生命周期**：`chrome.storage.session` 在浏览器关闭时清空——符合验收标准第 5 条（不要求跨浏览器重启恢复）。

## 验收自查

| # | 标准 | 实现点 |
| --- | --- | --- |
| 1 | 开关 discard/唤醒 reload | popup 开关 → `popup-sleep-tab`/`popup-wake-tab` → `tabs.discard`/`tabs.reload`，行状态由 `tab.discarded` 驱动 |
| 2 | 休眠全部跳过活跃/audible/pinned/白名单 | `shouldSkipInBatch()`（background.js） |
| 3 | 文章页滚动位置恢复 | `captureScroll()` + `restoreScroll()`，含内部滚动容器 |
| 4 | 表单草稿恢复（非密码框） | `captureForms()` 排除 password 等类型，`restoreForms()` 带对位校验并派发 input/change 事件 |
| 5 | 不要求重启后恢复 | 快照存 `storage.session`，关浏览器自动清空 |
| 6 | 权限最小化 | 见上表，无过度权限 |

## 手动测试路径

1. 打开若干网页，滚动一篇长文章到中部、在某个表单页填写内容。
2. popup 中对这些 tab 逐个打开开关 → 观察 tab 变灰（已休眠），popup 行显示「已休眠」。
3. 关闭开关唤醒 → 页面重新加载后滚动位置/表单内容应恢复。
4. 点「休眠全部」→ 确认活跃 tab、播放声音的 tab（如 YouTube）、固定 tab、白名单 tab 未被休眠。
5. 「唤醒全部」切换当前窗口/所有窗口范围验证。
