/**
 * ============================================================================
 * 随手记待办 & 提醒 - 核心逻辑（纯原生 JavaScript，无任何框架和构建工具）
 *
 * 【给初学者的阅读指南】
 * 这份代码按“职责”拆成了 8 个清晰的区块，你可以像看书一样从上往下读：
 *   第 1 区：配置常量（存储名字、快到期阈值）
 *   第 2 区：数据读写层（所有和 localStorage 打交道的代码都集中在这里！）
 *   第 3 区：内存状态（当前有哪些任务、正在看哪个标签页）
 *   第 4 区：工具函数（算日期、算倒计时、防注入转义、生成 .ics 日历文件）
 *   第 5 区：业务流转逻辑（把任务自动分到：待办 / 当天已办 / 历史已办）
 *   第 6 区：双保险提醒（浏览器原生定时提醒 + 导出手机日历 .ics）
 *   第 7 区：页面渲染（把数据变成看得到的 HTML 卡片）
 *   第 8 区：事件监听与启动（点按钮触发什么 + 注册 PWA 离线服务）
 * ============================================================================
 */

/* ============================================================================
   第 1 区：配置常量
   ============================================================================ */

// 保存在浏览器 localStorage 里的“抽屉名字”
const STORAGE_KEY = 'quick_todo_pwa_tasks_v1';

// 距离截止时间少于多少毫秒算“快到期”（这里设为 2 小时）
const URGENT_THRESHOLD_MS = 2 * 60 * 60 * 1000;

// 定时检查倒计时与到点提醒的频率（每 15 秒检查一次）
const TICK_INTERVAL_MS = 15 * 1000;

/* ============================================================================
   第 2 区：数据读写层（Data Storage Layer）
   ----------------------------------------------------------------------------
   【教学重点】
   这里把所有“存数据、读数据、改数据、删数据”的操作单独封装成了几个小函数。
   将来如果你想把数据存到云端服务器（比如 Supabase / Firebase / 自己的后端），
   只需要把下面这 5 个函数里的 localStorage 换成 fetch('/api/tasks')，
   页面其它代码几乎一行都不用改！
   ============================================================================ */

/**
 * 读取全部待办事项
 * @returns {Array<Object>} 任务数组，如果没有存过就返回空数组 []
 */
function loadTasks() {
  try {
    const rawText = localStorage.getItem(STORAGE_KEY);
    if (!rawText) return [];
    const parsed = JSON.parse(rawText);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    // 防止本地存储内容损坏导致整个页面白屏
    console.error('读取本地待办失败，已重置为空列表：', error);
    return [];
  }
}

/**
 * 把全部待办事项保存到浏览器 localStorage
 * @param {Array<Object>} tasks - 最新的完整任务数组
 */
function saveTasks(tasks) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
  } catch (error) {
    console.error('保存本地待办失败：', error);
    showToast('保存失败：浏览器存储空间可能已满', true);
  }
}

/**
 * 新增一条待办并持久化保存
 * @param {string} title - 事项内容
 * @param {string|null} deadlineISO - 截止时间（ISO 字符串），不填则为 null
 * @returns {Object} 新建好的任务对象
 */
function addTaskRecord(title, deadlineISO) {
  const newTask = {
    // 生成唯一编号：当前时间戳 + 随机字符，保证不会重复
    id: 'task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    title: title.trim(),
    deadline: deadlineISO || null, // null 表示普通待办，有值则显示倒计时
    completed: false,              // false = 待办，true = 已办
    createdAt: new Date().toISOString(),
    completedAt: null,             // 勾选完成的精确时间
    completedDate: null,           // 勾选完成当天的本地日期，格式如 "2026-12-16"（用于自动归档）
    notified: false                // 标记浏览器原生通知是否已经提醒过，避免重复弹窗
  };

  // 把新任务放进列表并保存
  state.tasks.unshift(newTask);
  saveTasks(state.tasks);
  return newTask;
}

/**
 * 更新某一条待办的部分字段并保存
 * @param {string} taskId - 任务 ID
 * @param {Object} updates - 要修改的字段，例如 { completed: true }
 */
function updateTaskRecord(taskId, updates) {
  state.tasks = state.tasks.map((task) =>
    task.id === taskId ? { ...task, ...updates } : task
  );
  saveTasks(state.tasks);
}

/**
 * 删除某一条待办并保存
 * @param {string} taskId - 任务 ID
 */
function deleteTaskRecord(taskId) {
  state.tasks = state.tasks.filter((task) => task.id !== taskId);
  saveTasks(state.tasks);
}

/* ============================================================================
   第 3 区：应用内存状态与页面元素引用
   ============================================================================ */

const state = {
  tasks: [],            // 当前所有任务的数组（启动时从 loadTasks() 加载）
  currentTab: 'todo',   // 当前选中的视图：'todo' | 'today' | 'history'
  lastDateKey: '',      // 记录上一次渲染时的“今天是哪天”，用来感知跨零点自动归档
  deferredInstallPrompt: null // 暂存浏览器提供的 PWA 安装事件
};

// 一次性把页面上常用的 HTML 元素找出来存成变量，后面直接用
const dom = {
  todayDateLabel: document.getElementById('today-date-label'),
  notifyToggleBtn: document.getElementById('notify-toggle-btn'),
  notifyToggleText: document.getElementById('notify-toggle-text'),
  installPwaBtn: document.getElementById('install-pwa-btn'),

  todoForm: document.getElementById('todo-form'),
  titleInput: document.getElementById('task-title-input'),
  deadlineInput: document.getElementById('task-deadline-input'),
  clearDeadlineBtn: document.getElementById('clear-deadline-btn'),
  quickTimeChips: document.querySelectorAll('.chip-btn'),

  tabButtons: document.querySelectorAll('.tab-btn'),
  countTodo: document.getElementById('count-todo'),
  countToday: document.getElementById('count-today'),
  countHistory: document.getElementById('count-history'),

  listContainer: document.getElementById('task-list-container'),
  toastContainer: document.getElementById('toast-container')
};

/* ============================================================================
   第 4 区：实用工具函数（日期、倒计时、安全转义、.ics 生成）
   ============================================================================ */

/**
 * 补零小工具：把数字 5 变成 "05"，方便拼日期时间
 */
function pad2(num) {
  return String(num).padStart(2, '0');
}

/**
 * 获取本地日期的“年月日钥匙”，例如 "2026-12-16"
 * 注意：必须用本地时间而不是 UTC 时间，否则国内早上 8 点前会被算成昨天！
 */
function getLocalDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  return `${year}-${month}-${day}`;
}

/**
 * 把 <input type="datetime-local"> 的值（如 "2026-12-16T20:00"）安全解析为 ISO 字符串
 * 手动拆解年月日时分，避免不同手机浏览器解析日期字符串时的时区差异
 */
function parseLocalDateTimeToISO(value) {
  if (!value) return null;
  const [datePart, timePart] = value.split('T');
  if (!datePart || !timePart) return null;
  const [year, month, day] = datePart.split('-').map(Number);
  const [hour, minute] = timePart.split(':').map(Number);
  const dateObj = new Date(year, month - 1, day, hour, minute, 0, 0);
  return Number.isNaN(dateObj.getTime()) ? null : dateObj.toISOString();
}

/**
 * 把 Date 对象转成 <input type="datetime-local"> 认识的格式："YYYY-MM-DDTHH:mm"
 */
function toDateTimeLocalValue(date) {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  );
}

/**
 * 把日期格式化成顶部显示的友好中文，例如："12月16日 星期三"
 */
function formatHeaderDate(date = new Date()) {
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  return `${date.getMonth() + 1}月${date.getDate()}日 ${weekdays[date.getDay()]}`;
}

/**
 * 把历史日期钥匙（如 "2026-12-15"）转成更易读的分组标题（如 "昨天 · 2026-12-15"）
 */
function formatHistoryDateTitle(dateKey) {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayKey = getLocalDateKey(yesterday);

  if (dateKey === yesterdayKey) {
    return `昨天 · ${dateKey}`;
  }

  // 解析年月日来算出星期几
  const [y, m, d] = dateKey.split('-').map(Number);
  const dateObj = new Date(y, m - 1, d);
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return `${dateKey} ${weekdays[dateObj.getDay()]}`;
}

/**
 * 把 ISO 时间格式化为短时间，例如 "14:35" 或 "12/16 14:35"
 */
function formatShortTime(isoString, includeDate = false) {
  if (!isoString) return '';
  const date = new Date(isoString);
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (!includeDate) return hm;
  return `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
}

/**
 * 计算某个截止时间的倒计时文案，并判断是否属于“快到期或已过期（标红）”
 * @param {string} deadlineISO
 * @returns {{ text: string, isUrgent: boolean, isOverdue: boolean }}
 */
function getCountdownInfo(deadlineISO) {
  const now = Date.now();
  const target = new Date(deadlineISO).getTime();
  const diffMs = target - now;

  // 把毫秒换算成“天 / 小时 / 分钟”的易读文字
  const formatDuration = (ms) => {
    const totalMinutes = Math.max(1, Math.round(Math.abs(ms) / 60000));
    const days = Math.floor(totalMinutes / (60 * 24));
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
    const minutes = totalMinutes % 60;

    if (days > 0) return `${days}天${hours > 0 ? hours + '小时' : ''}`;
    if (hours > 0) return `${hours}小时${minutes > 0 ? minutes + '分' : ''}`;
    return `${minutes}分钟`;
  };

  if (diffMs <= 0) {
    return {
      text: `已过期 ${formatDuration(diffMs)}`,
      isUrgent: true,
      isOverdue: true
    };
  }

  if (diffMs <= URGENT_THRESHOLD_MS) {
    return {
      text: `快到期 · 剩 ${formatDuration(diffMs)}`,
      isUrgent: true,
      isOverdue: false
    };
  }

  return {
    text: `剩 ${formatDuration(diffMs)}（${formatShortTime(deadlineISO, true)}）`,
    isUrgent: false,
    isOverdue: false
  };
}

/**
 * HTML 安全转义函数
 * 防止用户在输入框里输入 <script> 等字符时被浏览器当成代码执行（防 XSS）
 */
function escapeHTML(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 在屏幕底部弹出一条 2.5 秒自动消失的轻提示
 */
function showToast(message, isAlert = false) {
  const el = document.createElement('div');
  el.className = isAlert ? 'toast is-alert' : 'toast';
  el.textContent = message;
  dom.toastContainer.appendChild(el);

  setTimeout(() => {
    el.remove();
  }, 2800);
}

/* ============================================================================
   第 5 区：核心业务与三大视图自动流转逻辑
   ----------------------------------------------------------------------------
   三大视图怎么自动流转？规则其实超级简单：
   1. 待办（todo）：所有 completed === false 的事项。
      -> 排序规则：有截止时间的排在最前面（越早到期越靠前），没填截止时间的排后面。
   2. 当天已办（today）：completed === true，且 completedDate 等于“今天”的事项。
   3. 历史已办（history）：completed === true，且 completedDate 早于“今天”的事项。
      -> 只要过了一天（跨过午夜 00:00），“今天”的日期变了，昨天的“当天已办”
         就会自动流转到“历史已办”，无需手动点任何“归档”按钮！
   ============================================================================ */

function categorizeTasks(tasks) {
  const todayKey = getLocalDateKey();

  const todo = [];
  const todayDone = [];
  const historyDone = [];

  for (const task of tasks) {
    if (!task.completed) {
      todo.push(task);
    } else {
      // 兼容处理：如果有 completedDate 直接用，没有则从 completedAt 推算
      const doneDate =
        task.completedDate ||
        (task.completedAt ? getLocalDateKey(new Date(task.completedAt)) : todayKey);

      if (doneDate === todayKey) {
        todayDone.push(task);
      } else {
        historyDone.push({ ...task, completedDate: doneDate });
      }
    }
  }

  // 待办排序：有截止时间的排前面（按截止时间从早到晚），普通待办排后面（按创建时间从新到旧）
  todo.sort((a, b) => {
    const aHasDeadline = Boolean(a.deadline);
    const bHasDeadline = Boolean(b.deadline);

    if (aHasDeadline && !bHasDeadline) return -1;
    if (!aHasDeadline && bHasDeadline) return 1;

    if (aHasDeadline && bHasDeadline) {
      return new Date(a.deadline).getTime() - new Date(b.deadline).getTime();
    }

    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  // 当天已办：刚勾完的排最上面
  todayDone.sort(
    (a, b) => new Date(b.completedAt || 0).getTime() - new Date(a.completedAt || 0).getTime()
  );

  // 历史已办：按日期分组（最新的日期排在最上面）
  const historyGroupsMap = new Map();
  historyDone
    .sort((a, b) => new Date(b.completedAt || 0).getTime() - new Date(a.completedAt || 0).getTime())
    .forEach((task) => {
      const key = task.completedDate;
      if (!historyGroupsMap.has(key)) {
        historyGroupsMap.set(key, []);
      }
      historyGroupsMap.get(key).push(task);
    });

  // 把 Map 转成按日期倒序排列的数组：[ { dateKey: "2026-12-15", items: [...] }, ... ]
  const historyGroups = Array.from(historyGroupsMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([dateKey, items]) => ({ dateKey, items }));

  return {
    todo,
    todayDone,
    historyDone,
    historyGroups
  };
}

/**
 * 切换某条任务的“完成 / 未完成”状态
 */
function toggleTaskComplete(taskId) {
  const target = state.tasks.find((t) => t.id === taskId);
  if (!target) return;

  if (!target.completed) {
    // 从“待办”勾选完成 -> 进入“当天已办”
    const now = new Date();
    updateTaskRecord(taskId, {
      completed: true,
      completedAt: now.toISOString(),
      completedDate: getLocalDateKey(now)
    });
    showToast('已完成！已移入「当天已办」');
  } else {
    // 取消勾选 -> 重新放回“待办”
    updateTaskRecord(taskId, {
      completed: false,
      completedAt: null,
      completedDate: null,
      notified: false
    });
    showToast('已恢复到「待办」');
  }

  renderApp();
}

/* ============================================================================
   第 6 区：双保险提醒模块
   保险 1：网页开着时，使用浏览器原生 Notification API 到点弹窗提醒
   保险 2：把带截止时间的任务导出成标准 .ics 文件，一键加入手机系统日历（锁屏也不怕漏响）
   ============================================================================ */

/**
 * 刷新顶部“提醒权限”按钮的显示状态
 */
function updateNotificationButtonUI() {
  if (!('Notification' in window)) {
    dom.notifyToggleText.textContent = '不支持通知';
    dom.notifyToggleBtn.disabled = true;
    return;
  }

  const permission = Notification.permission;
  dom.notifyToggleBtn.classList.remove('is-enabled', 'is-denied');

  if (permission === 'granted') {
    dom.notifyToggleBtn.classList.add('is-enabled');
    dom.notifyToggleText.textContent = '提醒已开';
  } else if (permission === 'denied') {
    dom.notifyToggleBtn.classList.add('is-denied');
    dom.notifyToggleText.textContent = '提醒被拒';
  } else {
    dom.notifyToggleText.textContent = '开启提醒';
  }
}

/**
 * 点击顶部提醒按钮时，向浏览器申请通知权限
 */
async function handleNotificationPermissionClick() {
  if (!('Notification' in window)) {
    showToast('当前浏览器不支持系统通知，请使用「加入日历」功能', true);
    return;
  }

  if (Notification.permission === 'granted') {
    showToast('网页定时提醒已开启！锁屏建议搭配「加入日历」双保险');
    return;
  }

  if (Notification.permission === 'denied') {
    showToast('通知权限已被浏览器拦截，请在浏览器设置中允许通知', true);
    return;
  }

  try {
    const result = await Notification.requestPermission();
    updateNotificationButtonUI();
    if (result === 'granted') {
      showToast('已开启网页定时提醒！');
      new Notification('随手记待办提醒已就绪', {
        body: '网页开启期间，到达截止时间会自动弹窗提醒你。',
        icon: './icons/icon-192.png'
      });
    } else {
      showToast('未开启网页提醒，带截止时间的任务仍可导出到手机日历');
    }
  } catch (error) {
    console.error('申请通知权限出错：', error);
  }
}

/**
 * 定时巡检：检查有没有“到达截止时间且尚未提醒过”的待办
 */
function checkDueNotifications() {
  const now = Date.now();
  let hasChanges = false;

  state.tasks.forEach((task) => {
    if (task.completed || !task.deadline || task.notified) return;

    const dueTime = new Date(task.deadline).getTime();
    if (now >= dueTime) {
      // 标记已提醒，防止每 15 秒重复响
      task.notified = true;
      hasChanges = true;

      // 页面内红底提示条（保底可见）
      showToast(`⏰ 待办到期提醒：${task.title}`, true);

      // 浏览器原生系统通知（若用户已授权）
      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          new Notification('⏰ 待办到期提醒', {
            body: task.title,
            icon: './icons/icon-192.png',
            tag: task.id
          });
        } catch (err) {
          console.warn('发送浏览器通知失败：', err);
        }
      }
    }
  });

  if (hasChanges) {
    saveTasks(state.tasks);
  }
}

/**
 * 把 Date 对象格式化为 iCalendar (.ics) 标准 UTC 时间：YYYYMMDDTHHMMSSZ
 */
function formatICSDateUTC(date) {
  return (
    date.getUTCFullYear() +
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    'T' +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    'Z'
  );
}

/**
 * 转义 .ics 文本中的特殊符号（符合 RFC 5545 日历标准）
 */
function escapeICSText(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

/**
 * 生成并下载 .ics 日历文件（苹果 iOS 和安卓手机点击即可直接导入系统日历并设好闹钟）
 * @param {string} taskId
 */
function exportTaskToICS(taskId) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task || !task.deadline) return;

  const startDate = new Date(task.deadline);
  // 日历事件默认持续 30 分钟
  const endDate = new Date(startDate.getTime() + 30 * 60 * 1000);
  const nowDate = new Date();

  // 组装标准 iCalendar 文本内容（附带 2 个闹钟：提前 15 分钟 + 准点提醒）
  const icsLines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//QuickTodoPWA//CN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${task.id}@quick-todo-pwa`,
    `DTSTAMP:${formatICSDateUTC(nowDate)}`,
    `DTSTART:${formatICSDateUTC(startDate)}`,
    `DTEND:${formatICSDateUTC(endDate)}`,
    `SUMMARY:${escapeICSText(task.title)}`,
    `DESCRIPTION:${escapeICSText('来自「随手记待办」的双保险日历提醒')}`,
    // 闹钟 1：提前 15 分钟提醒
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT15M',
    `DESCRIPTION:${escapeICSText('15分钟后到期：' + task.title)}`,
    'END:VALARM',
    // 闹钟 2：截止时间准点提醒
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:PT0M',
    `DESCRIPTION:${escapeICSText('待办到期：' + task.title)}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR'
  ];

  // iCalendar 规范要求使用 \r\n 作为换行符
  const icsContent = icsLines.join('\r\n');
  const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
  const downloadUrl = URL.createObjectURL(blob);

  // 过滤文件名里的非法字符
  const safeFileName = task.title.replace(/[\\/:*?"<>|]/g, '').slice(0, 24) || 'todo-reminder';
  const link = document.createElement('a');
  link.href = downloadUrl;
  link.download = `${safeFileName}.ics`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  // 稍后释放临时内存地址
  setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
  showToast('已导出 .ics 文件，打开即可加入手机日历');
}

/* ============================================================================
   第 7 区：界面渲染模块（把数据画到屏幕上）
   ============================================================================ */

/**
 * 生成单条任务卡片的 HTML 字符串
 */
function buildTaskCardHTML(task, viewType) {
  const isDone = task.completed;
  let isUrgent = false;
  let metaBadgesHTML = '';

  if (viewType === 'todo') {
    // 待办视图：如果有截止时间，显示倒计时 + 「加入手机日历」按钮
    if (task.deadline) {
      const countdown = getCountdownInfo(task.deadline);
      isUrgent = countdown.isUrgent;
      const badgeClass = countdown.isUrgent ? 'badge badge-urgent' : 'badge badge-countdown';
      const icon = countdown.isUrgent ? '🔥' : '⏳';

      metaBadgesHTML = `
        <div class="task-meta">
          <span class="${badgeClass}">${icon} ${escapeHTML(countdown.text)}</span>
          <button
            type="button"
            class="ics-btn"
            data-action="export-ics"
            data-id="${escapeHTML(task.id)}"
            title="导出 .ics 文件加入手机系统日历，防止锁屏漏响"
          >
            📅 加入日历
          </button>
        </div>
      `;
    }
  } else {
    // 当天已办 / 历史已办视图：显示勾选完成的时间
    const doneTimeText = task.completedAt ? formatShortTime(task.completedAt) : '';
    metaBadgesHTML = `
      <div class="task-meta">
        <span class="badge badge-done-time">✓ 完成于 ${escapeHTML(doneTimeText)}</span>
      </div>
    `;
  }

  const cardClasses = ['task-card'];
  if (isUrgent && !isDone) cardClasses.push('is-urgent');
  if (isDone) cardClasses.push('is-done');

  return `
    <article class="${cardClasses.join(' ')}" data-task-id="${escapeHTML(task.id)}">
      <button
        type="button"
        class="check-btn ${isDone ? 'checked' : ''}"
        data-action="toggle"
        data-id="${escapeHTML(task.id)}"
        aria-label="${isDone ? '取消完成' : '标记为已完成'}"
      >
        ✓
      </button>

      <div class="task-body">
        <p class="task-title">${escapeHTML(task.title)}</p>
        ${metaBadgesHTML}
      </div>

      <button
        type="button"
        class="delete-btn"
        data-action="delete"
        data-id="${escapeHTML(task.id)}"
        title="删除此事项"
        aria-label="删除此事项"
      >
        🗑
      </button>
    </article>
  `;
}

/**
 * 生成空状态卡片（当某个视图一条任务都没有时展示）
 */
function buildEmptyStateHTML(icon, title, desc) {
  return `
    <div class="empty-state">
      <div class="empty-icon" aria-hidden="true">${icon}</div>
      <h2 class="empty-title">${title}</h2>
      <p class="empty-desc">${desc}</p>
    </div>
  `;
}

/**
 * 渲染整个应用视图（更新日期、数字角标、以及当前标签页里的列表）
 */
function renderApp() {
  // 1. 更新顶部今天日期
  const todayKey = getLocalDateKey();
  state.lastDateKey = todayKey;
  dom.todayDateLabel.textContent = formatHeaderDate();

  // 2. 把任务自动分流到三大视图
  const { todo, todayDone, historyDone, historyGroups } = categorizeTasks(state.tasks);

  // 3. 更新三大视图标签上的数量角标
  dom.countTodo.textContent = todo.length;
  dom.countToday.textContent = todayDone.length;
  dom.countHistory.textContent = historyDone.length;

  // 4. 根据当前选中的标签页，渲染对应内容
  if (state.currentTab === 'todo') {
    if (todo.length === 0) {
      dom.listContainer.innerHTML = buildEmptyStateHTML(
        '✨',
        '暂无待办事项',
        '在上方输入框随手记一件事吧，截止时间可留空。'
      );
      return;
    }

    const hint = '<p class="view-hint">有截止时间的事项已自动排在前面，快到期或已过期将标红提醒</p>';
    dom.listContainer.innerHTML =
      hint + todo.map((task) => buildTaskCardHTML(task, 'todo')).join('');
    return;
  }

  if (state.currentTab === 'today') {
    if (todayDone.length === 0) {
      dom.listContainer.innerHTML = buildEmptyStateHTML(
        '🌱',
        '今天还没有已完成事项',
        '去「待办」里勾选完成的事情会自动出现在这里，明天自动归档到历史。'
      );
      return;
    }

    const hint = '<p class="view-hint">今天勾选完成的事项，过了今天午夜会自动归档到「历史已办」</p>';
    dom.listContainer.innerHTML =
      hint + todayDone.map((task) => buildTaskCardHTML(task, 'today')).join('');
    return;
  }

  // 历史已办视图：按日期分组折叠（默认展开最近一天，其余日期折叠）
  if (historyGroups.length === 0) {
    dom.listContainer.innerHTML = buildEmptyStateHTML(
      '🗂️',
      '还没有历史归档记录',
      '过去日期完成的待办会自动按日期折叠归档到这里，方便随时回顾。'
    );
    return;
  }

  const hint = '<p class="view-hint">点击日期标题可展开或折叠当天的已完成记录</p>';
  const groupsHTML = historyGroups
    .map((group, index) => {
      // 最近的一天默认展开，其余历史日期默认折叠，页面干净不冗长
      const openAttr = index === 0 ? 'open' : '';
      const cardsHTML = group.items.map((task) => buildTaskCardHTML(task, 'history')).join('');

      return `
        <details class="history-group" ${openAttr}>
          <summary class="history-summary">
            <span class="history-summary-left">
              <span class="history-arrow" aria-hidden="true">▶</span>
              <span>${escapeHTML(formatHistoryDateTitle(group.dateKey))}</span>
            </span>
            <span class="history-count">${group.items.length} 项</span>
          </summary>
          <div class="history-items">
            ${cardsHTML}
          </div>
        </details>
      `;
    })
    .join('');

  dom.listContainer.innerHTML = hint + groupsHTML;
}

/* ============================================================================
   第 8 区：事件绑定与程序启动入口
   ============================================================================ */

/**
 * 同步“清除截止时间”小叉按钮的显示状态
 */
function syncClearDeadlineBtn() {
  if (dom.deadlineInput.value) {
    dom.clearDeadlineBtn.classList.remove('hidden');
  } else {
    dom.clearDeadlineBtn.classList.add('hidden');
  }
}

/**
 * 快捷设置截止时间（+1小时 / 今晚20:00 / 明早09:00）
 */
function applyQuickDeadline(type) {
  const target = new Date();

  if (type === '1h') {
    target.setTime(target.getTime() + 60 * 60 * 1000);
  } else if (type === 'tonight') {
    target.setHours(20, 0, 0, 0);
    // 如果现在已经过了今晚 20:00，就顺延到明天 20:00
    if (target.getTime() <= Date.now()) {
      target.setDate(target.getDate() + 1);
    }
  } else if (type === 'tomorrow') {
    target.setDate(target.getDate() + 1);
    target.setHours(9, 0, 0, 0);
  }

  dom.deadlineInput.value = toDateTimeLocalValue(target);
  syncClearDeadlineBtn();
}

/**
 * 绑定页面上所有的交互事件
 */
function bindEvents() {
  // 1. 提交表单：添加新待办
  dom.todoForm.addEventListener('submit', (event) => {
    event.preventDefault(); // 阻止浏览器默认刷新页面

    const title = dom.titleInput.value.trim();
    if (!title) {
      dom.titleInput.focus();
      return;
    }

    // 截止时间是选填的：没填就是 null，填了就安全转成标准 ISO 时间保存
    const rawDeadline = dom.deadlineInput.value;
    const deadlineISO = parseLocalDateTimeToISO(rawDeadline);

    addTaskRecord(title, deadlineISO);

    // 清空输入框，方便连续速记下一条
    dom.titleInput.value = '';
    dom.deadlineInput.value = '';
    syncClearDeadlineBtn();

    // 如果当前在“已办”视图里添加新事项，自动切回“待办”视图，立刻看到刚加的任务
    if (state.currentTab !== 'todo') {
      switchTab('todo');
    } else {
      renderApp();
    }

    showToast(deadlineISO ? '已添加带倒计时的待办' : '已添加到待办');
  });

  // 2. 截止时间输入框变化 & 清除按钮
  dom.deadlineInput.addEventListener('input', syncClearDeadlineBtn);
  dom.clearDeadlineBtn.addEventListener('click', () => {
    dom.deadlineInput.value = '';
    syncClearDeadlineBtn();
  });

  // 3. 快捷时间标签点击
  dom.quickTimeChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      applyQuickDeadline(chip.dataset.quickTime);
    });
  });

  // 4. 三大视图标签切换
  dom.tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab(btn.dataset.tab);
    });
  });

  // 5. 列表内按钮点击（使用“事件委托”，无论列表动态渲染多少条任务，只需绑定一次！）
  dom.listContainer.addEventListener('click', (event) => {
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;

    const action = actionEl.dataset.action;
    const taskId = actionEl.dataset.id;

    if (action === 'toggle') {
      toggleTaskComplete(taskId);
    } else if (action === 'delete') {
      deleteTaskRecord(taskId);
      renderApp();
      showToast('已删除该事项');
    } else if (action === 'export-ics') {
      exportTaskToICS(taskId);
    }
  });

  // 6. 顶部通知权限按钮
  dom.notifyToggleBtn.addEventListener('click', handleNotificationPermissionClick);

  // 7. 监听浏览器“可以安装 PWA 到桌面”事件
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    state.deferredInstallPrompt = event;
    dom.installPwaBtn.classList.remove('hidden');
  });

  dom.installPwaBtn.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    dom.installPwaBtn.classList.add('hidden');
  });

  // 8. 手机切回前台（解锁或切回标签页）时立刻刷新一次倒计时和跨天归档
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      checkDueNotifications();
      renderApp();
    }
  });
}

/**
 * 切换当前激活的视图标签
 */
function switchTab(tabName) {
  state.currentTab = tabName;
  dom.tabButtons.forEach((btn) => {
    const isActive = btn.dataset.tab === tabName;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  });
  renderApp();
}

/**
 * 注册 Service Worker（让应用支持离线打开和添加到手机主屏幕）
 */
function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch((error) => {
        console.warn('Service Worker 注册失败（本地 file:// 直接打开时属正常现象）：', error);
      });
    });
  }
}

/**
 * 程序总入口：页面加载完成后执行
 */
function initApp() {
  // 1. 从本地存储把历史待办读出来
  state.tasks = loadTasks();

  // 2. 更新提醒按钮状态 & 绑定所有交互事件
  updateNotificationButtonUI();
  bindEvents();

  // 3. 首次把界面画出来，并立刻检查有没有已到期任务
  renderApp();
  checkDueNotifications();

  // 4. 启动定时器：每 15 秒刷新一次倒计时、检查到点通知、并在跨过午夜时自动归档
  setInterval(() => {
    checkDueNotifications();
    const todayKey = getLocalDateKey();
    // 在待办视图时定时刷新倒计时；或者发现已经跨天时强制刷新归档
    if (state.currentTab === 'todo' || todayKey !== state.lastDateKey) {
      renderApp();
    }
  }, TICK_INTERVAL_MS);

  // 5. 注册 PWA Service Worker
  registerServiceWorker();
}

// 启动应用！
initApp();
