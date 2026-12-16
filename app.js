/**
 * ============================================================================
 * 随手记待办 & 提醒 - AWS 云端多端同步版（纯原生 JavaScript，无任何构建工具）
 *
 * 【给初学者的阅读指南】
 * 这份代码在原有纯原生架构基础上升级了“云端认证 + 云端数据库”，依然按职责清晰分区：
 *   第 1 区：AWS 配置与常量（Cognito 账号池、Lambda 后端接口地址）
 *   第 2 区：Cognito 认证服务层（登录、注册、邮箱验证码确认、自动刷新 Token、退出）
 *   第 3 区：云端数据读写层（统一带 Bearer Token 调用 GET/POST/PUT/DELETE 接口，401 自动续期）
 *   第 4 区：应用内存状态与页面元素引用
 *   第 5 区：实用工具函数（日期、倒计时、防注入转义、.ics 生成、轻量 Loading）
 *   第 6 区：核心业务与三大视图自动流转（待办 / 当天已办 / 历史已办）
 *   第 7 区：双保险提醒（浏览器原生定时提醒 + 导出手机日历 .ics）
 *   第 8 区：页面渲染（认证界面切换 + 待办列表渲染）
 *   第 9 区：事件监听与启动入口（启动时自动判断登录态 + 注册 PWA Service Worker）
 * ============================================================================
 */

/* ============================================================================
   第 1 区：AWS 配置与全局常量
   ============================================================================ */

const AWS_CONFIG = {
  region: 'ap-northeast-1',
  userPoolId: 'ap-northeast-1_PR4Ixf6NF',
  clientId: '5tajo57tnj4rmg31b381rkmutk',
  // Cognito 公开身份认证 HTTP 接口（无需引入第三方 SDK，直接用浏览器原生 fetch 调用）
  cognitoEndpoint: 'https://cognito-idp.ap-northeast-1.amazonaws.com/',
  // AWS Lambda Function URL 后端接口根地址（统一去掉末尾斜杠方便拼接 /tasks）
  apiBaseUrl: 'https://gsdkgg4vq63easjxffmzcjjuam0sjcqj.lambda-url.ap-northeast-1.on.aws'
};

// 仅用于在浏览器本地保存登录凭证（AccessToken / IdToken / RefreshToken / 邮箱）
const AUTH_STORAGE_KEY = 'quick_todo_cognito_auth_v1';

// 距离截止时间少于 2 小时算“快到期”（标红提醒）
const URGENT_THRESHOLD_MS = 2 * 60 * 60 * 1000;

// 定时检查倒计时与到点提醒的频率（每 15 秒检查一次）
const TICK_INTERVAL_MS = 15 * 1000;

/* ============================================================================
   第 2 区：Amazon Cognito 认证服务层
   ----------------------------------------------------------------------------
   原理说明：
   Amazon Cognito 本身提供标准的公开 JSON HTTP 接口，只要请求头带上：
     Content-Type: application/x-amz-json-1.1
     X-Amz-Target: AWSCognitoIdentityProviderService.<操作名>
   就能直接完成注册、邮箱验证、密码登录和 RefreshToken 自动续期。
   ============================================================================ */

/**
 * 底层通用函数：向 Cognito 公开 HTTP 接口发一次请求
 * @param {string} targetAction - 例如 'InitiateAuth' | 'SignUp' | 'ConfirmSignUp'
 * @param {Object} payload - 请求体 JSON
 */
async function cognitoRequest(targetAction, payload) {
  const response = await fetch(AWS_CONFIG.cognitoEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-amz-json-1.1',
      'X-Amz-Target': `AWSCognitoIdentityProviderService.${targetAction}`
    },
    body: JSON.stringify(payload)
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    // Cognito 错误类型形如 "NotAuthorizedException" 或带前缀 "com.amazonaws...#NotAuthorizedException"
    const rawType = data.__type || '';
    const code = rawType.includes('#') ? rawType.split('#').pop() : rawType;
    const error = new Error(translateCognitoError(code, data.message));
    error.code = code;
    error.rawMessage = data.message || '';
    throw error;
  }

  return data;
}

/**
 * 把 Cognito 返回的英文错误码翻译成通俗易懂的中文提示
 */
function translateCognitoError(code, fallbackMsg) {
  const map = {
    NotAuthorizedException: '邮箱或密码错误，请检查后重试',
    UserNotFoundException: '该邮箱尚未注册，请先切换到「注册」创建账号',
    UserNotConfirmedException: '账号尚未完成邮箱验证，请先输入邮件中的验证码',
    UsernameExistsException: '该邮箱已经注册过了，请直接登录或去验证邮箱',
    InvalidPasswordException: '密码不符合安全要求：需至少 8 位，包含大小写字母、数字和特殊符号',
    CodeMismatchException: '验证码不正确，请核对邮件中的 6 位数字',
    ExpiredCodeException: '验证码已过期，请点击下方「重新发送验证码」',
    LimitExceededException: '操作过于频繁，请稍等片刻再试',
    TooManyRequestsException: '请求过于频繁，请稍后再试',
    InvalidParameterException: '输入格式不正确，请检查邮箱或密码格式'
  };
  return map[code] || fallbackMsg || '认证请求失败，请检查网络连接';
}

/**
 * 从本地 localStorage 读取已保存的登录凭证
 */
function loadAuthSession() {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.accessToken) return null;
    return parsed;
  } catch (error) {
    console.error('读取登录凭证失败：', error);
    return null;
  }
}

/**
 * 将登录凭证（Access Token / ID Token / Refresh Token）保存到 localStorage
 */
function saveAuthSession(session) {
  state.auth = session;
  localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
}

/**
 * 清除本地登录凭证与内存任务（退出登录或登录失效时调用）
 */
function clearAuthSession() {
  state.auth = null;
  state.tasks = [];
  localStorage.removeItem(AUTH_STORAGE_KEY);
}

/**
 * 尝试从 JWT ID Token 中解码用户邮箱（仅用于界面展示当前登录邮箱）
 */
function extractEmailFromIdToken(idToken) {
  try {
    const payloadBase64 = idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const jsonStr = decodeURIComponent(
      atob(payloadBase64)
        .split('')
        .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
        .join('')
    );
    const payload = JSON.parse(jsonStr);
    return payload.email || payload['cognito:username'] || '';
  } catch {
    return '';
  }
}

/**
 * 邮箱 + 密码登录（使用 Cognito ALLOW_USER_PASSWORD_AUTH 流程）
 */
async function cognitoSignIn(email, password) {
  const result = await cognitoRequest('InitiateAuth', {
    AuthFlow: 'USER_PASSWORD_AUTH',
    ClientId: AWS_CONFIG.clientId,
    AuthParameters: {
      USERNAME: email,
      PASSWORD: password
    }
  });

  const authResult = result.AuthenticationResult;
  if (!authResult || !authResult.AccessToken) {
    throw new Error('登录未返回有效令牌，请检查账号状态');
  }

  const session = {
    email: email || extractEmailFromIdToken(authResult.IdToken),
    accessToken: authResult.AccessToken,
    idToken: authResult.IdToken || '',
    refreshToken: authResult.RefreshToken || '',
    expiresAt: Date.now() + (authResult.ExpiresIn || 3600) * 1000
  };

  saveAuthSession(session);
  return session;
}

/**
 * 邮箱注册新账号（注册成功后 Cognito 会自动发验证码到该邮箱）
 */
async function cognitoSignUp(email, password) {
  return cognitoRequest('SignUp', {
    ClientId: AWS_CONFIG.clientId,
    Username: email,
    Password: password,
    UserAttributes: [{ Name: 'email', Value: email }]
  });
}

/**
 * 提交邮箱验证码，激活刚注册的账号
 */
async function cognitoConfirmSignUp(email, code) {
  return cognitoRequest('ConfirmSignUp', {
    ClientId: AWS_CONFIG.clientId,
    Username: email,
    ConfirmationCode: code
  });
}

/**
 * 重新发送邮箱注册验证码
 */
async function cognitoResendCode(email) {
  return cognitoRequest('ResendConfirmationCode', {
    ClientId: AWS_CONFIG.clientId,
    Username: email
  });
}

// 防止多个并发请求同时 401 时重复触发刷新 Token 的“防抖锁”
let ongoingRefreshPromise = null;

/**
 * 使用 Refresh Token 自动刷新 Access Token / ID Token（ALLOW_REFRESH_TOKEN_AUTH）
 * @returns {Promise<Object|null>} 刷新成功返回最新 session，失败返回 null
 */
async function refreshAuthSession() {
  if (!state.auth || !state.auth.refreshToken) {
    return null;
  }

  // 如果此刻已经有一个刷新请求在路上，直接复用它的结果
  if (ongoingRefreshPromise) {
    return ongoingRefreshPromise;
  }

  ongoingRefreshPromise = (async () => {
    try {
      const result = await cognitoRequest('InitiateAuth', {
        AuthFlow: 'REFRESH_TOKEN_AUTH',
        ClientId: AWS_CONFIG.clientId,
        AuthParameters: {
          REFRESH_TOKEN: state.auth.refreshToken
        }
      });

      const authResult = result.AuthenticationResult;
      if (!authResult || !authResult.AccessToken) {
        return null;
      }

      // Cognito 刷新令牌时不会重新下发 RefreshToken，需要保留原来的 refreshToken
      const updatedSession = {
        ...state.auth,
        accessToken: authResult.AccessToken,
        idToken: authResult.IdToken || state.auth.idToken,
        expiresAt: Date.now() + (authResult.ExpiresIn || 3600) * 1000
      };

      saveAuthSession(updatedSession);
      return updatedSession;
    } catch (error) {
      console.warn('刷新 Token 失败，需要重新登录：', error);
      return null;
    } finally {
      ongoingRefreshPromise = null;
    }
  })();

  return ongoingRefreshPromise;
}

/**
 * 退出登录（尽量通知 Cognito 吊销当前设备令牌，并清空本地登录态）
 */
async function cognitoSignOut() {
  const token = state.auth && state.auth.accessToken;
  clearAuthSession();

  if (token) {
    // 尽力吊销云端会话，就算网络异常或令牌已过期也不影响本地立刻退出
    cognitoRequest('GlobalSignOut', { AccessToken: token }).catch(() => {});
  }
}

/* ============================================================================
   第 3 区：云端数据读写层（AWS Lambda Function URL API）
   ----------------------------------------------------------------------------
   【教学重点】
   这里就是上一版预留的“数据读写层”！
   以前读写 localStorage 的 4 个函数，现在全部无缝替换成了云端 REST API：
     - loadTasks()        -> GET    /tasks
     - addTaskRecord()    -> POST   /tasks
     - updateTaskRecord() -> PUT    /tasks/{taskId}
     - deleteTaskRecord() -> DELETE /tasks/{taskId}
   所有请求统一经过 apiRequest()，自动带 Authorization: Bearer <accessToken>、
   自动显示顶部轻量 Loading、遇到 401 自动刷新 Token 并重试一次！
   ============================================================================ */

/**
 * 统一封装的后端 API 请求函数
 * @param {string} path - 接口路径，例如 '/tasks' 或 '/tasks/task_123'
 * @param {Object} options - fetch 选项（method、body 等）
 * @param {boolean} isRetryAfterRefresh - 内部标记：是否已经是刷新 Token 后的重试
 */
async function apiRequest(path, options = {}, isRetryAfterRefresh = false) {
  if (!state.auth || !state.auth.accessToken) {
    handleSessionExpired();
    throw new Error('请先登录账号');
  }

  setGlobalLoading(true);
  try {
    const url = `${AWS_CONFIG.apiBaseUrl}${path}`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${state.auth.accessToken}`,
      ...(options.headers || {})
    };

    const response = await fetch(url, {
      ...options,
      headers
    });

    // 如果后端返回 401（Access Token 过期或无效）
    if (response.status === 401) {
      if (!isRetryAfterRefresh) {
        // 第 1 次遇到 401：尝试用 Refresh Token 静默续期并重发刚刚的请求
        const refreshed = await refreshAuthSession();
        if (refreshed) {
          return apiRequest(path, options, true);
        }
      }
      // 刷新失败或重试后仍为 401：清空登录态，跳转回登录页
      handleSessionExpired();
      throw new Error('登录已过期，请重新登录');
    }

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(data.error || `云端请求失败（状态码 ${response.status}）`);
    }

    return data;
  } catch (error) {
    // 浏览器断网或 CORS 异常时，fetch 会抛出 TypeError
    if (error instanceof TypeError) {
      throw new Error('网络连接失败，请检查网络后重试');
    }
    throw error;
  } finally {
    setGlobalLoading(false);
  }
}

/**
 * 将后端 DynamoDB 返回的任务对象标准化，确保前端始终能读到 id 和 taskId
 */
function normalizeTaskFromServer(raw) {
  const id = String(raw.taskId || raw.id);
  return {
    id,
    taskId: id,
    title: String(raw.title || ''),
    deadline: raw.deadline || null,
    completed: Boolean(raw.completed),
    createdAt: raw.createdAt || new Date().toISOString(),
    updatedAt: raw.updatedAt || raw.createdAt || new Date().toISOString(),
    completedAt: raw.completedAt || null,
    completedDate: raw.completedDate || null,
    notified: Boolean(raw.notified)
  };
}

/**
 * 【查】从云端拉取当前账号的全部待办事项：GET /tasks
 * @returns {Promise<Array<Object>>}
 */
async function loadTasks() {
  const data = await apiRequest('/tasks', { method: 'GET' });
  const rawList = Array.isArray(data.tasks) ? data.tasks : [];
  return rawList.map(normalizeTaskFromServer);
}

/**
 * 【增】向云端新增一条待办事项：POST /tasks
 * @param {string} title - 事项内容
 * @param {string|null} deadlineISO - 截止时间（ISO 字符串），选填
 * @returns {Promise<Object>} 云端保存成功后的任务对象
 */
async function addTaskRecord(title, deadlineISO) {
  const taskId = 'task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  const payload = {
    id: taskId,
    taskId,
    title: title.trim(),
    deadline: deadlineISO || null,
    completed: false,
    createdAt: new Date().toISOString(),
    completedAt: null,
    completedDate: null,
    notified: false
  };

  const data = await apiRequest('/tasks', {
    method: 'POST',
    body: JSON.stringify(payload)
  });

  const savedTask = normalizeTaskFromServer(data.task || payload);
  state.tasks.unshift(savedTask);
  return savedTask;
}

/**
 * 【改】更新云端某一条待办事项：PUT /tasks/{taskId}
 * 注意：后端 Lambda 使用 DynamoDB put_item（整条覆盖写入），
 *       因此这里必须把完整任务字段与要更新的字段合并后一起发送！
 * @param {string} taskId - 任务 ID
 * @param {Object} updates - 要修改的字段
 * @returns {Promise<Object|null>}
 */
async function updateTaskRecord(taskId, updates) {
  const existing = state.tasks.find((t) => t.id === taskId);
  if (!existing) return null;

  const mergedPayload = {
    ...existing,
    ...updates,
    id: taskId,
    taskId
  };

  const data = await apiRequest(`/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PUT',
    body: JSON.stringify(mergedPayload)
  });

  const updatedTask = normalizeTaskFromServer(data.task || mergedPayload);
  state.tasks = state.tasks.map((task) => (task.id === taskId ? updatedTask : task));
  return updatedTask;
}

/**
 * 【删】删除云端某一条待办事项：DELETE /tasks/{taskId}
 * @param {string} taskId - 任务 ID
 */
async function deleteTaskRecord(taskId) {
  await apiRequest(`/tasks/${encodeURIComponent(taskId)}`, {
    method: 'DELETE'
  });
  state.tasks = state.tasks.filter((task) => task.id !== taskId);
}

/* ============================================================================
   第 4 区：应用内存状态与页面元素引用
   ============================================================================ */

const state = {
  auth: null,                 // 当前登录会话：{ email, accessToken, idToken, refreshToken, expiresAt }
  authMode: 'login',          // 认证页当前标签：'login' | 'register' | 'confirm'
  tasks: [],                  // 当前云端待办列表
  currentTab: 'todo',         // 待办主界面标签：'todo' | 'today' | 'history'
  lastDateKey: '',            // 上一次渲染时的“今天是哪天”（感知跨零点自动归档）
  isInitialLoading: false,    // 首次进页面拉取云端数据时显示骨架/加载提示
  activeRequestCount: 0,      // 当前正在进行的网络请求数（控制顶部 Loading 条）
  inFlightTaskIds: new Set(), // 正在同步中的任务 ID 集合，防止手机连点导致重复提交
  confirmingDeleteId: null,   // 当前处于“确认删除”二次确认状态的任务 ID
  confirmDeleteTimer: null,   // 删除二次确认的 3 秒自动恢复定时器
  undoToastTimer: null,       // 底部 5 秒撤销条的自动关闭定时器
  deferredInstallPrompt: null // 暂存 PWA 原生安装事件
};

const dom = {
  // 全局 Loading 条、气泡 & 安装引导弹窗
  loadingBar: document.getElementById('global-loading-bar'),
  toastContainer: document.getElementById('toast-container'),
  installGuideModal: document.getElementById('install-guide-modal'),
  installGuideBody: document.getElementById('install-guide-body'),
  installGuideCloseBtn: document.getElementById('install-guide-close-btn'),
  installGuideOkBtn: document.getElementById('install-guide-ok-btn'),

  // 认证页元素
  authView: document.getElementById('auth-view'),
  authTabButtons: document.querySelectorAll('.auth-tab-btn'),
  authMessage: document.getElementById('auth-message'),

  loginForm: document.getElementById('login-form'),
  loginEmail: document.getElementById('login-email'),
  loginPassword: document.getElementById('login-password'),
  loginSubmitBtn: document.getElementById('login-submit-btn'),

  registerForm: document.getElementById('register-form'),
  registerEmail: document.getElementById('register-email'),
  registerPassword: document.getElementById('register-password'),
  registerPasswordConfirm: document.getElementById('register-password-confirm'),
  registerSubmitBtn: document.getElementById('register-submit-btn'),

  confirmForm: document.getElementById('confirm-form'),
  confirmEmail: document.getElementById('confirm-email'),
  confirmCode: document.getElementById('confirm-code'),
  confirmSubmitBtn: document.getElementById('confirm-submit-btn'),
  resendCodeBtn: document.getElementById('resend-code-btn'),

  // 主应用页元素
  appView: document.getElementById('app-view'),
  todayDateLabel: document.getElementById('today-date-label'),
  notifyToggleBtn: document.getElementById('notify-toggle-btn'),
  notifyToggleText: document.getElementById('notify-toggle-text'),
  installPwaBtn: document.getElementById('install-pwa-btn'),

  userEmailLabel: document.getElementById('user-email-label'),
  syncNowBtn: document.getElementById('sync-now-btn'),
  syncIcon: document.getElementById('sync-icon'),
  logoutBtn: document.getElementById('logout-btn'),

  todoForm: document.getElementById('todo-form'),
  titleInput: document.getElementById('task-title-input'),
  addTaskBtn: document.getElementById('add-task-btn'),
  deadlineInput: document.getElementById('task-deadline-input'),
  clearDeadlineBtn: document.getElementById('clear-deadline-btn'),
  quickTimeChips: document.querySelectorAll('.chip-btn'),

  tabButtons: document.querySelectorAll('.tab-btn'),
  countTodo: document.getElementById('count-todo'),
  countToday: document.getElementById('count-today'),
  countHistory: document.getElementById('count-history'),

  listContainer: document.getElementById('task-list-container')
};

/* ============================================================================
   第 5 区：实用工具函数（日期、倒计时、安全转义、Loading 反馈）
   ============================================================================ */

function pad2(num) {
  return String(num).padStart(2, '0');
}

/**
 * 获取本地日期的“年月日钥匙”，例如 "2026-12-16"
 */
function getLocalDateKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * 把 <input type="datetime-local"> 的值安全解析为 ISO 字符串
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

function toDateTimeLocalValue(date) {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  );
}

function formatHeaderDate(date = new Date()) {
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  return `${date.getMonth() + 1}月${date.getDate()}日 ${weekdays[date.getDay()]}`;
}

function formatHistoryDateTitle(dateKey) {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (dateKey === getLocalDateKey(yesterday)) {
    return `昨天 · ${dateKey}`;
  }

  const [y, m, d] = dateKey.split('-').map(Number);
  const dateObj = new Date(y, m - 1, d);
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return `${dateKey} ${weekdays[dateObj.getDay()]}`;
}

function formatShortTime(isoString, includeDate = false) {
  if (!isoString) return '';
  const date = new Date(isoString);
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (!includeDate) return hm;
  return `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
}

/**
 * 计算倒计时文字及是否需要红色高亮（已过期或 2 小时内到期）
 */
function getCountdownInfo(deadlineISO) {
  const diffMs = new Date(deadlineISO).getTime() - Date.now();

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
    return { text: `已过期 ${formatDuration(diffMs)}`, isUrgent: true, isOverdue: true };
  }
  if (diffMs <= URGENT_THRESHOLD_MS) {
    return { text: `快到期 · 剩 ${formatDuration(diffMs)}`, isUrgent: true, isOverdue: false };
  }
  return {
    text: `剩 ${formatDuration(diffMs)}（${formatShortTime(deadlineISO, true)}）`,
    isUrgent: false,
    isOverdue: false
  };
}

function escapeHTML(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message, isAlert = false) {
  const el = document.createElement('div');
  el.className = isAlert ? 'toast is-alert' : 'toast';
  el.textContent = message;
  dom.toastContainer.appendChild(el);

  setTimeout(() => {
    el.remove();
  }, 3000);
}

/**
 * 简单延时小工具（用于等待约 0.4 秒的勾选划线淡出动画）
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 在屏幕底部弹出持续 5 秒的「撤销完成」提示条
 * @param {string} taskId - 刚刚完成的任务 ID
 * @param {string} taskTitle - 任务标题
 */
function showUndoCompleteToast(taskId, taskTitle) {
  // 清理旧的撤销条，避免连续勾选时堆叠多条
  if (state.undoToastTimer) {
    clearTimeout(state.undoToastTimer);
    state.undoToastTimer = null;
  }
  dom.toastContainer.querySelectorAll('.toast-undo').forEach((node) => node.remove());

  const shortTitle =
    taskTitle && taskTitle.length > 14 ? taskTitle.slice(0, 14) + '…' : taskTitle || '该任务';

  const el = document.createElement('div');
  el.className = 'toast-undo';
  el.innerHTML = `
    <span class="toast-undo-text">已完成「${escapeHTML(shortTitle)}」</span>
    <button type="button" class="toast-undo-btn">撤销</button>
    <div class="toast-undo-progress" aria-hidden="true"></div>
  `;

  const undoBtn = el.querySelector('.toast-undo-btn');
  undoBtn.addEventListener('click', async () => {
    if (state.undoToastTimer) {
      clearTimeout(state.undoToastTimer);
      state.undoToastTimer = null;
    }
    el.remove();
    await undoTaskComplete(taskId);
  });

  dom.toastContainer.appendChild(el);

  state.undoToastTimer = setTimeout(() => {
    el.remove();
    state.undoToastTimer = null;
  }, 5000);
}

/**
 * 控制顶部轻量 Loading 进度条与同步图标旋转状态
 */
function setGlobalLoading(isStarting) {
  state.activeRequestCount = Math.max(0, state.activeRequestCount + (isStarting ? 1 : -1));
  const isBusy = state.activeRequestCount > 0;

  dom.loadingBar.classList.toggle('hidden', !isBusy);
  if (dom.syncIcon) {
    dom.syncIcon.classList.toggle('is-spinning', isBusy);
  }
}

/**
 * 控制表单提交按钮的加载态（防重复点击）
 */
function setButtonLoading(button, isLoading, loadingText) {
  if (!button) return;
  if (isLoading) {
    button.dataset.originalText = button.textContent;
    button.textContent = loadingText;
    button.disabled = true;
  } else {
    if (button.dataset.originalText) {
      button.textContent = button.dataset.originalText;
    }
    button.disabled = false;
  }
}

/* ============================================================================
   第 6 区：核心业务与三大视图自动流转逻辑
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

  // 待办排序：有截止时间的排最前面（按到期时间从早到晚），普通待办按创建时间从新到旧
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

  // 当天已办：刚勾完的排最前面
  todayDone.sort(
    (a, b) => new Date(b.completedAt || 0).getTime() - new Date(a.completedAt || 0).getTime()
  );

  // 历史已办：按日期倒序分组折叠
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

  const historyGroups = Array.from(historyGroupsMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([dateKey, items]) => ({ dateKey, items }));

  return { todo, todayDone, historyDone, historyGroups };
}

/**
 * 从云端拉取最新待办并刷新界面
 * @param {{ silent?: boolean, showInitialState?: boolean }} options
 */
async function syncTasksFromCloud({ silent = false, showInitialState = false } = {}) {
  if (!state.auth) return;

  if (showInitialState) {
    state.isInitialLoading = true;
    renderApp();
  }

  try {
    state.tasks = await loadTasks();
    state.isInitialLoading = false;
    renderApp();
    checkDueNotifications();
    if (!silent) {
      showToast('已从云端同步最新待办');
    }
  } catch (error) {
    state.isInitialLoading = false;
    renderApp();
    if (!silent) {
      showToast(error.message || '同步云端数据失败', true);
    }
  }
}

/**
 * 重置任何处于“3 秒二次确认”状态的删除按钮
 */
function clearDeleteConfirm() {
  if (state.confirmDeleteTimer) {
    clearTimeout(state.confirmDeleteTimer);
    state.confirmDeleteTimer = null;
  }

  if (state.confirmingDeleteId) {
    const prevId = state.confirmingDeleteId;
    state.confirmingDeleteId = null;

    const escapedId = window.CSS && CSS.escape ? CSS.escape(prevId) : prevId;
    const btn = dom.listContainer.querySelector(
      `.delete-btn[data-id="${escapedId}"]`
    );
    if (btn) {
      btn.classList.remove('is-confirming');
      btn.textContent = '🗑';
      btn.title = '删除此事项';
      btn.setAttribute('aria-label', '删除此事项');
    }
  }
}

/**
 * 点击删除按钮时的防误删二步流程：
 * 第 1 次点击 -> 原地变为红色「确认删除」（3 秒内未点自动恢复）
 * 第 2 次点击 -> 真正调用云端 DELETE 接口删除
 */
function handleDeleteClick(taskId, buttonEl) {
  if (state.inFlightTaskIds.has(taskId)) return;

  // 已经在 3 秒确认态里再次点击 -> 执行真正删除
  if (state.confirmingDeleteId === taskId) {
    clearDeleteConfirm();
    handleDeleteTask(taskId);
    return;
  }

  // 首次点击 -> 先复原其它可能正在确认的按钮，再把当前按钮变成红色「确认删除」
  clearDeleteConfirm();
  state.confirmingDeleteId = taskId;

  if (buttonEl) {
    buttonEl.classList.add('is-confirming');
    buttonEl.textContent = '确认删除';
    buttonEl.title = '3 秒内再次点击确认删除';
    buttonEl.setAttribute('aria-label', '再次点击确认删除');
  }

  state.confirmDeleteTimer = setTimeout(() => {
    clearDeleteConfirm();
  }, 3000);
}

/**
 * 点击底部 5 秒撤销条的「撤销」：立刻恢复任务为未完成并同步云端
 */
async function undoTaskComplete(taskId) {
  if (state.inFlightTaskIds.has(taskId)) return;
  const target = state.tasks.find((t) => t.id === taskId);
  if (!target || !target.completed) return;

  state.inFlightTaskIds.add(taskId);
  try {
    await updateTaskRecord(taskId, {
      completed: false,
      completedAt: null,
      completedDate: null,
      notified: false
    });
    renderApp();
    showToast('已撤销，任务已恢复到「待办」');
  } catch (error) {
    showToast(error.message || '撤销失败，请重试', true);
  } finally {
    state.inFlightTaskIds.delete(taskId);
  }
}

/**
 * 切换某条任务的完成/未完成状态并同步到云端（PUT /tasks/{taskId}）
 * 勾选完成时：先播放约 0.4 秒划线淡出动画，再移入「当天已办」并弹出 5 秒撤销条
 */
async function toggleTaskComplete(taskId) {
  if (state.inFlightTaskIds.has(taskId)) return;
  const target = state.tasks.find((t) => t.id === taskId);
  if (!target) return;

  clearDeleteConfirm();

  const willComplete = !target.completed;
  const now = new Date();
  const updates = willComplete
    ? {
        completed: true,
        completedAt: now.toISOString(),
        completedDate: getLocalDateKey(now)
      }
    : {
        completed: false,
        completedAt: null,
        completedDate: null,
        notified: false
      };

  const escapedTaskId = window.CSS && CSS.escape ? CSS.escape(taskId) : taskId;
  const cardEl = willComplete
    ? dom.listContainer.querySelector(`.task-card[data-task-id="${escapedTaskId}"]`)
    : null;

  state.inFlightTaskIds.add(taskId);
  try {
    if (willComplete) {
      // 播放约 0.4 秒划线淡出动画，同时并行向 AWS 云端提交状态更新
      if (cardEl) {
        cardEl.classList.add('is-completing');
      }
      await Promise.all([updateTaskRecord(taskId, updates), sleep(400)]);
      renderApp();
      showUndoCompleteToast(taskId, target.title);
    } else {
      await updateTaskRecord(taskId, updates);
      renderApp();
      showToast('已恢复到「待办」');
    }
  } catch (error) {
    if (cardEl) {
      cardEl.classList.remove('is-completing');
    }
    showToast(error.message || '更新状态失败，请重试', true);
  } finally {
    state.inFlightTaskIds.delete(taskId);
  }
}

/**
 * 删除某条任务并同步到云端（DELETE /tasks/{taskId}）
 */
async function handleDeleteTask(taskId) {
  if (state.inFlightTaskIds.has(taskId)) return;
  state.inFlightTaskIds.add(taskId);
  try {
    await deleteTaskRecord(taskId);
    renderApp();
    showToast('已从云端删除该事项');
  } catch (error) {
    showToast(error.message || '删除失败，请重试', true);
  } finally {
    state.inFlightTaskIds.delete(taskId);
  }
}

/* ============================================================================
   第 7 区：双保险提醒模块（浏览器原生通知 + 导出手机日历 .ics）
   ============================================================================ */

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
 * 定时巡检到点任务：触发弹窗并把 notified: true 同步回云端，避免多端重复弹窗
 */
function checkDueNotifications() {
  if (!state.auth) return;
  const now = Date.now();

  state.tasks.forEach((task) => {
    if (task.completed || !task.deadline || task.notified) return;

    const dueTime = new Date(task.deadline).getTime();
    if (now >= dueTime) {
      // 先在内存里标记已提醒，防止下一轮定时器重复触发
      task.notified = true;

      showToast(`⏰ 待办到期提醒：${task.title}`, true);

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

      // 静默把已提醒状态同步到云端（失败也不打扰用户）
      updateTaskRecord(task.id, { notified: true }).catch(() => {});
    }
  });
}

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

function escapeICSText(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function exportTaskToICS(taskId) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task || !task.deadline) return;

  const startDate = new Date(task.deadline);
  const endDate = new Date(startDate.getTime() + 30 * 60 * 1000);
  const nowDate = new Date();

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
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT15M',
    `DESCRIPTION:${escapeICSText('15分钟后到期：' + task.title)}`,
    'END:VALARM',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:PT0M',
    `DESCRIPTION:${escapeICSText('待办到期：' + task.title)}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR'
  ];

  const blob = new Blob([icsLines.join('\r\n')], { type: 'text/calendar;charset=utf-8' });
  const downloadUrl = URL.createObjectURL(blob);

  const safeFileName = task.title.replace(/[\\/:*?"<>|]/g, '').slice(0, 24) || 'todo-reminder';
  const link = document.createElement('a');
  link.href = downloadUrl;
  link.download = `${safeFileName}.ics`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
  showToast('已导出 .ics 文件，打开即可加入手机日历');
}

/* ============================================================================
   第 8 区：界面渲染模块（认证页切换 + 待办主界面渲染）
   ============================================================================ */

/**
 * 在认证页顶部显示一条内联提示（错误用红色，成功用绿色）
 */
function showAuthMessage(text, type = 'error') {
  dom.authMessage.textContent = text;
  dom.authMessage.className = `auth-message is-${type}`;
}

function clearAuthMessage() {
  dom.authMessage.textContent = '';
  dom.authMessage.className = 'auth-message hidden';
}

/**
 * 切换认证页的 3 种模式：'login' | 'register' | 'confirm'
 */
function switchAuthMode(mode, prefillEmail = '') {
  state.authMode = mode;
  clearAuthMessage();

  dom.authTabButtons.forEach((btn) => {
    const isActive = btn.dataset.authMode === mode;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  });

  dom.loginForm.classList.toggle('hidden', mode !== 'login');
  dom.registerForm.classList.toggle('hidden', mode !== 'register');
  dom.confirmForm.classList.toggle('hidden', mode !== 'confirm');

  if (prefillEmail) {
    if (mode === 'login') dom.loginEmail.value = prefillEmail;
    if (mode === 'confirm') dom.confirmEmail.value = prefillEmail;
  }
}

/**
 * 进入“未登录状态”：展示登录页，隐藏待办主界面
 */
function showAuthView(message = '') {
  dom.appView.classList.add('hidden');
  dom.authView.classList.remove('hidden');
  switchAuthMode('login');
  if (message) {
    showAuthMessage(message, 'error');
  }
}

/**
 * 进入“已登录状态”：展示待办主界面，并从云端拉取任务
 */
function enterAppView() {
  dom.authView.classList.add('hidden');
  dom.appView.classList.remove('hidden');
  dom.userEmailLabel.textContent = (state.auth && state.auth.email) || '云端已登录';
  updateNotificationButtonUI();
  syncTasksFromCloud({ silent: true, showInitialState: true });
}

/**
 * Token 失效且无法刷新时的统一兜底处理
 */
function handleSessionExpired() {
  clearAuthSession();
  showAuthView('登录状态已过期，请重新登录');
}

function buildTaskCardHTML(task, viewType) {
  const isDone = task.completed;
  let isUrgent = false;
  let metaBadgesHTML = '';

  if (viewType === 'todo') {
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
    const doneTimeText = task.completedAt ? formatShortTime(task.completedAt) : '';
    metaBadgesHTML = `
      <div class="task-meta">
        <span class="badge badge-done-time">✓ 完成于 ${escapeHTML(doneTimeText)}</span>
      </div>
    `;
  }

  const isConfirmingDelete = state.confirmingDeleteId === task.id;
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
        class="delete-btn ${isConfirmingDelete ? 'is-confirming' : ''}"
        data-action="delete"
        data-id="${escapeHTML(task.id)}"
        title="${isConfirmingDelete ? '3 秒内再次点击确认删除' : '删除此事项'}"
        aria-label="${isConfirmingDelete ? '再次点击确认删除' : '删除此事项'}"
      >
        ${isConfirmingDelete ? '确认删除' : '🗑'}
      </button>
    </article>
  `;
}

function buildEmptyStateHTML(icon, title, desc) {
  return `
    <div class="empty-state">
      <div class="empty-icon" aria-hidden="true">${icon}</div>
      <h2 class="empty-title">${title}</h2>
      <p class="empty-desc">${desc}</p>
    </div>
  `;
}

function renderApp() {
  const todayKey = getLocalDateKey();
  state.lastDateKey = todayKey;
  dom.todayDateLabel.textContent = formatHeaderDate();

  if (state.isInitialLoading) {
    dom.listContainer.innerHTML = buildEmptyStateHTML(
      '☁️',
      '正在从云端同步待办...',
      '请稍候，正在加载你在手机和电脑上的待办记录。'
    );
    return;
  }

  const { todo, todayDone, historyDone, historyGroups } = categorizeTasks(state.tasks);

  dom.countTodo.textContent = todo.length;
  dom.countToday.textContent = todayDone.length;
  dom.countHistory.textContent = historyDone.length;

  if (state.currentTab === 'todo') {
    if (todo.length === 0) {
      dom.listContainer.innerHTML = buildEmptyStateHTML(
        '✨',
        '暂无待办事项',
        '在上方输入框随手记一件事吧，添加后会自动同步到云端。'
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
   第 9 区：事件绑定与程序启动入口
   ============================================================================ */

function syncClearDeadlineBtn() {
  dom.clearDeadlineBtn.classList.toggle('hidden', !dom.deadlineInput.value);
}

function applyQuickDeadline(type) {
  const target = new Date();
  if (type === '1h') {
    target.setTime(target.getTime() + 60 * 60 * 1000);
  } else if (type === 'tonight') {
    target.setHours(20, 0, 0, 0);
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

function switchTab(tabName) {
  clearDeleteConfirm();
  state.currentTab = tabName;
  dom.tabButtons.forEach((btn) => {
    const isActive = btn.dataset.tab === tabName;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  });
  renderApp();
}

function bindAuthEvents() {
  // 切换 登录 / 注册 / 验证邮箱 标签
  dom.authTabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      switchAuthMode(btn.dataset.authMode);
    });
  });

  // 提交登录表单
  dom.loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAuthMessage();

    const email = dom.loginEmail.value.trim().toLowerCase();
    const password = dom.loginPassword.value;
    if (!email || !password) return;

    setButtonLoading(dom.loginSubmitBtn, true, '正在登录...');
    try {
      await cognitoSignIn(email, password);
      dom.loginPassword.value = '';
      showToast('登录成功，欢迎回来！');
      enterAppView();
    } catch (error) {
      if (error.code === 'UserNotConfirmedException') {
        // 如果账号还没验证邮箱，贴心自动切到验证邮箱页并填好邮箱
        switchAuthMode('confirm', email);
        showAuthMessage('该账号尚未完成邮箱验证，请输入邮件中的 6 位验证码。', 'error');
      } else {
        showAuthMessage(error.message, 'error');
      }
    } finally {
      setButtonLoading(dom.loginSubmitBtn, false);
    }
  });

  // 提交注册表单
  dom.registerForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAuthMessage();

    const email = dom.registerEmail.value.trim().toLowerCase();
    const password = dom.registerPassword.value;
    const confirmPwd = dom.registerPasswordConfirm.value;

    if (password !== confirmPwd) {
      showAuthMessage('两次输入的密码不一致，请重新确认', 'error');
      return;
    }

    setButtonLoading(dom.registerSubmitBtn, true, '正在注册...');
    try {
      await cognitoSignUp(email, password);
      dom.registerPassword.value = '';
      dom.registerPasswordConfirm.value = '';

      // 注册成功，自动切到“验证邮箱”页并预填邮箱
      switchAuthMode('confirm', email);
      showAuthMessage('注册成功！验证码已发送到你的邮箱，请查收并输入验证码。', 'success');
      dom.confirmCode.focus();
    } catch (error) {
      showAuthMessage(error.message, 'error');
    } finally {
      setButtonLoading(dom.registerSubmitBtn, false);
    }
  });

  // 提交邮箱验证码确认表单
  dom.confirmForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAuthMessage();

    const email = dom.confirmEmail.value.trim().toLowerCase();
    const code = dom.confirmCode.value.trim();
    if (!email || !code) return;

    setButtonLoading(dom.confirmSubmitBtn, true, '正在验证...');
    try {
      await cognitoConfirmSignUp(email, code);
      dom.confirmCode.value = '';

      // 验证成功，切回登录页并预填邮箱
      switchAuthMode('login', email);
      showAuthMessage('邮箱验证成功！现在可以用刚刚的账号密码登录了。', 'success');
      dom.loginPassword.focus();
    } catch (error) {
      showAuthMessage(error.message, 'error');
    } finally {
      setButtonLoading(dom.confirmSubmitBtn, false);
    }
  });

  // 重新发送邮箱验证码
  dom.resendCodeBtn.addEventListener('click', async () => {
    clearAuthMessage();
    const email = dom.confirmEmail.value.trim().toLowerCase();
    if (!email) {
      showAuthMessage('请先填写需要接收验证码的邮箱地址', 'error');
      dom.confirmEmail.focus();
      return;
    }

    setButtonLoading(dom.resendCodeBtn, true, '正在重新发送...');
    try {
      await cognitoResendCode(email);
      showAuthMessage('新的验证码已发送至你的邮箱，请注意查收（含垃圾邮件箱）。', 'success');
    } catch (error) {
      showAuthMessage(error.message, 'error');
    } finally {
      setButtonLoading(dom.resendCodeBtn, false);
    }
  });
}

function bindAppEvents() {
  // 1. 提交新待办（POST /tasks）
  dom.todoForm.addEventListener('submit', async (event) => {
    event.preventDefault();

    const title = dom.titleInput.value.trim();
    if (!title) {
      dom.titleInput.focus();
      return;
    }

    const deadlineISO = parseLocalDateTimeToISO(dom.deadlineInput.value);
    setButtonLoading(dom.addTaskBtn, true, '保存中');

    try {
      await addTaskRecord(title, deadlineISO);

      dom.titleInput.value = '';
      dom.deadlineInput.value = '';
      syncClearDeadlineBtn();

      if (state.currentTab !== 'todo') {
        switchTab('todo');
      } else {
        renderApp();
      }
      showToast(deadlineISO ? '已同步带倒计时的待办到云端' : '已同步新待办到云端');
    } catch (error) {
      showToast(error.message || '添加待办失败，请重试', true);
    } finally {
      setButtonLoading(dom.addTaskBtn, false);
    }
  });

  // 2. 截止时间输入与快捷时间按钮
  dom.deadlineInput.addEventListener('input', syncClearDeadlineBtn);
  dom.clearDeadlineBtn.addEventListener('click', () => {
    dom.deadlineInput.value = '';
    syncClearDeadlineBtn();
  });
  dom.quickTimeChips.forEach((chip) => {
    chip.addEventListener('click', () => applyQuickDeadline(chip.dataset.quickTime));
  });

  // 3. 三大视图标签切换
  dom.tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // 4. 列表项操作（事件委托：只有精准点复选框才勾选，删除需二次确认，点文字不误触）
  dom.listContainer.addEventListener('click', (event) => {
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) {
      clearDeleteConfirm();
      return;
    }

    const action = actionEl.dataset.action;
    const taskId = actionEl.dataset.id;

    if (action === 'toggle') {
      toggleTaskComplete(taskId);
    } else if (action === 'delete') {
      handleDeleteClick(taskId, actionEl);
    } else if (action === 'export-ics') {
      clearDeleteConfirm();
      exportTaskToICS(taskId);
    }
  });

  // 点击列表外其它区域时，自动取消“确认删除”状态
  document.addEventListener('click', (event) => {
    if (state.confirmingDeleteId && !event.target.closest('.delete-btn')) {
      clearDeleteConfirm();
    }
  });

  // 5. 手动同步 & 退出登录
  dom.syncNowBtn.addEventListener('click', () => {
    syncTasksFromCloud({ silent: false });
  });

  dom.logoutBtn.addEventListener('click', async () => {
    clearDeleteConfirm();
    await cognitoSignOut();
    showAuthView();
    showToast('已安全退出登录');
  });

  // 6. 通知权限 & 兼容国内浏览器的常驻 PWA 安装按钮
  dom.notifyToggleBtn.addEventListener('click', handleNotificationPermissionClick);
  syncInstallButtonVisibility();

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    state.deferredInstallPrompt = event;
    syncInstallButtonVisibility();
  });

  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    syncInstallButtonVisibility();
    showToast('已安装到桌面，以后可以直接从桌面图标打开！');
  });

  dom.installPwaBtn.addEventListener('click', handleInstallButtonClick);

  // 安装引导弹窗关闭事件（点叉号、点「我知道了」、点遮罩层或按 Esc 均可关闭）
  dom.installGuideCloseBtn.addEventListener('click', closeInstallGuideModal);
  dom.installGuideOkBtn.addEventListener('click', closeInstallGuideModal);
  dom.installGuideModal.addEventListener('click', (event) => {
    if (event.target === dom.installGuideModal) {
      closeInstallGuideModal();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !dom.installGuideModal.classList.contains('hidden')) {
      closeInstallGuideModal();
    }
  });

  // 7. 切回网页前台时静默从云端拉一次最新数据（手机改完，电脑切回来自动同步！）
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.auth) {
      syncTasksFromCloud({ silent: true });
    }
  });
}

/**
 * 判断当前是否已经运行在「独立安装好的桌面 PWA 应用」模式
 */
function isStandalonePWA() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

/**
 * 同步顶部「📲 安装」按钮显示状态：
 * 常驻显示，仅当检测到已处于独立应用模式（standalone）时自动隐藏
 */
function syncInstallButtonVisibility() {
  if (!dom.installPwaBtn) return;
  dom.installPwaBtn.classList.toggle('hidden', isStandalonePWA());
}

/**
 * 点击顶部「📲 安装」按钮：
 * - 支持原生 PWA 安装（已捕获 beforeinstallprompt）-> 直接弹出原生安装弹窗
 * - 国内自带浏览器 / iOS Safari 等未触发该事件 -> 弹出分场景图文步骤引导弹窗
 */
async function handleInstallButtonClick() {
  if (state.deferredInstallPrompt) {
    try {
      state.deferredInstallPrompt.prompt();
      const choice = await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      if (choice && choice.outcome === 'accepted') {
        dom.installPwaBtn.classList.add('hidden');
        showToast('正在添加到桌面...');
      }
      return;
    } catch (error) {
      console.warn('原生 PWA 安装弹窗调用失败，已切换为手动引导：', error);
      state.deferredInstallPrompt = null;
    }
  }

  openInstallGuideModal();
}

/**
 * 自动识别手机系统与浏览器环境，弹出对应的「添加到桌面」引导弹窗
 */
function openInstallGuideModal() {
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const isInAppBrowser = /MicroMessenger|QQ\/|Weibo/i.test(ua);

  let html = '';

  if (isIOS) {
    html = `
      <span class="guide-env-badge">🍎 已识别：iOS / Safari 浏览器</span>
      ${
        isInAppBrowser
          ? '<div class="guide-tip">检测到当前在微信 / QQ 内置浏览器中打开，请先点击右上角 <strong>「⋯」</strong> 选择 <strong>「在默认浏览器 / Safari 中打开」</strong>，再按下面步骤添加。</div>'
          : ''
      }
      <ol class="guide-steps">
        <li class="guide-step">
          <span class="guide-step-num">1</span>
          <div>点击 Safari 浏览器底部的 <strong>分享图标（方框带向上箭头 ⎋）</strong></div>
        </li>
        <li class="guide-step">
          <span class="guide-step-num">2</span>
          <div>在弹出的菜单中向上滑动，找到并点击 <strong>「添加到主屏幕」</strong></div>
        </li>
        <li class="guide-step">
          <span class="guide-step-num">3</span>
          <div>点击右上角 <strong>「添加」</strong>，手机桌面就会出现「随手待办」独立图标</div>
        </li>
      </ol>
    `;
  } else if (isAndroid) {
    html = `
      <span class="guide-env-badge">🤖 已识别：安卓浏览器</span>
      ${
        isInAppBrowser
          ? '<div class="guide-tip">检测到当前在微信 / QQ 内打开，请先点击右上角 <strong>「⋯」</strong> 选择 <strong>「在浏览器中打开」</strong>，再添加到桌面。</div>'
          : ''
      }
      <ol class="guide-steps">
        <li class="guide-step">
          <span class="guide-step-num">1</span>
          <div>点击浏览器底部或右上角的菜单按钮 <strong>「≡」</strong> 或 <strong>「⋮」</strong></div>
        </li>
        <li class="guide-step">
          <span class="guide-step-num">2</span>
          <div>在菜单中选择 <strong>「添加到桌面」</strong> 或 <strong>「发送至桌面」</strong>（部分手机在「工具箱 / 添加书签」里）</div>
        </li>
        <li class="guide-step">
          <span class="guide-step-num">3</span>
          <div>点击 <strong>「确定 / 添加」</strong>，即可在桌面像 App 一样一键打开</div>
        </li>
      </ol>
      <div class="guide-tip">
        <strong>桌面没出现图标？</strong> 国产手机系统可能会默认拦截快捷方式，请前往手机 <strong>「设置 → 应用管理 → 当前浏览器 → 权限管理」</strong>，开启 <strong>「桌面快捷方式」</strong> 权限后再重新添加。
      </div>
      <div class="guide-tip guide-tip-blue">
        <strong>更佳体验建议：</strong> 使用 <strong>Edge</strong> 或 <strong>Chrome</strong> 浏览器打开本网址，点「安装」可直接唤起系统原生 PWA 安装，全屏体验更完整。
      </div>
    `;
  } else {
    html = `
      <span class="guide-env-badge">💻 已识别：桌面端浏览器</span>
      <ol class="guide-steps">
        <li class="guide-step">
          <span class="guide-step-num">1</span>
          <div>在 <strong>Edge / Chrome</strong> 地址栏最右侧点击 <strong>安装应用图标</strong>（或右上角菜单「⋮」→「安装应用 / 将此站点作为应用安装」）</div>
        </li>
        <li class="guide-step">
          <span class="guide-step-num">2</span>
          <div>在手机上访问本网址时：<strong>安卓自带浏览器</strong> 点底部「≡」或「⋮」→「添加到桌面」；<strong>iPhone Safari</strong> 点底部分享图标 →「添加到主屏幕」</div>
        </li>
      </ol>
      <div class="guide-tip guide-tip-blue">
        <strong>提示：</strong> 国产安卓浏览器如无法添加桌面图标，可在手机设置中为该浏览器开启「桌面快捷方式」权限，或换用 Edge / Chrome 浏览器。
      </div>
    `;
  }

  dom.installGuideBody.innerHTML = html;
  dom.installGuideModal.classList.remove('hidden');
}

function closeInstallGuideModal() {
  dom.installGuideModal.classList.add('hidden');
}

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
 * 程序总入口：检查本地登录凭证 -> 已登录进主界面，未登录显示认证页
 */
function initApp() {
  bindAuthEvents();
  bindAppEvents();
  registerServiceWorker();

  // 尝试恢复上次登录态
  const savedSession = loadAuthSession();
  if (savedSession && savedSession.accessToken) {
    state.auth = savedSession;
    enterAppView();
  } else {
    showAuthView();
  }

  // 每 15 秒刷新一次倒计时、检查到点通知，并在跨午夜时自动归档
  setInterval(() => {
    if (!state.auth) return;
    checkDueNotifications();
    const todayKey = getLocalDateKey();
    if (state.currentTab === 'todo' || todayKey !== state.lastDateKey) {
      renderApp();
    }
  }, TICK_INTERVAL_MS);
}

// 启动应用！
initApp();
