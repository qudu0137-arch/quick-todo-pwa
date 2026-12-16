# 随手记待办 & 提醒（AWS 云端多端同步 PWA 版）

一个**手机竖屏优先**、支持**手机与电脑多端实时同步**的「随手记待办 & 双保险提醒」网页应用。

- **在线访问（GitHub Pages）**：https://qudu0137-arch.github.io/quick-todo-pwa/
- **后端架构**：Amazon Cognito（账号认证）+ AWS Lambda Function URL（REST API）+ Amazon DynamoDB（云端存储）
- **前端架构**：纯原生 `HTML + CSS + JavaScript`，无 React/Vue、无构建工具，代码按职责清晰分区并附详细中文注释。

---

## 核心功能一览

- **多端云端同步**：通过邮箱注册 / 验证码激活 / 登录账号，待办数据实时保存在 AWS 云端；支持手动点 `↻ 同步` 以及切换回网页自动静默拉取最新数据。
- **Token 自动续期**：登录后将 `Access Token`、`ID Token`、`Refresh Token` 缓存在本地；每次请求云端自动携带 `Authorization: Bearer <accessToken>`，遇到 `401` 时自动用 `Refresh Token` 静默刷新并重试，彻底过期则安全退回登录页。
- **随手速记**：顶部输入事项回车即可添加；截止时间完全**选填**（不填为普通待办，填了显示实时倒计时），提供 `+1小时` / `今晚 20:00` / `明早 09:00` 快捷按钮。
- **三大视图自动流转**：
  - **待办**：未完成事项；有截止时间的排最前面，快到期（2 小时内）或已过期用**红色标签**高亮。
  - **当天已办**：今天勾选完成的事项。
  - **历史已办**：过了一天自动归档到这里，按日期分组折叠，方便随时回顾。
- **双保险提醒**：网页开启时支持浏览器原生 `Notification` 到点弹窗；带截止时间任务自带 `📅 加入日历` 按钮，一键导出 `.ics` 文件交给手机系统日历防锁屏漏响。

---

## 一、文件结构大白话图解

```text
├── index.html          # 【骨架】包含「未登录认证页（登录/注册/验证邮箱）」与「登录后待办主界面」
├── style.css           # 【皮肤】手机竖屏排版、认证卡片、顶部轻量 Loading 条、红色紧急标签
├── app.js              # 【大脑】Cognito 认证服务 + 云端 REST API 读写层 + 自动归档 + 双保险提醒
├── manifest.json       # 【身份证】PWA 应用名称、图标与全屏打开配置
├── sw.js               # 【离线管家】仅缓存同源静态外壳，AWS 云端请求直连网络不缓存
├── icons/              # 【应用图标】SVG + 192px / 512px PNG
└── README.md           # 【说明书】项目原理、接口说明与启动验证指南
```

---

## 二、云端认证与数据流转图解

```mermaid
flowchart TD
    U["用户在手机 / 电脑打开网页"] --> C{"本地有登录 Token?"}
    C -- "没有" --> AUTH["显示认证页\n(登录 / 注册 / 邮箱验证码确认)"]
    AUTH --> COG["Amazon Cognito 公开 HTTP 接口\n(USER_PASSWORD_AUTH / SignUp / ConfirmSignUp)"]
    COG -- "返回 Access / ID / Refresh Token" --> LS[("localStorage\n仅存登录凭证")]
    LS --> MAIN["进入待办主界面"]
    C -- "有" --> MAIN

    MAIN --> API["云端数据读写层 (app.js 第 3 区)\n请求头带 Authorization: Bearer <accessToken>"]
    API --> LAMBDA["AWS Lambda Function URL\nGET / POST / PUT / DELETE /tasks"]
    LAMBDA --> DDB[("Amazon DynamoDB\n按 userId 隔离存储")]
    LAMBDA -- "返回 401" --> REFRESH["自动用 Refresh Token 静默续期\n失败则跳回登录页"]
    REFRESH --> API
```

---

## 三、后端接口约定（AWS Lambda Function URL）

所有业务请求统一携带：
- `Content-Type: application/json`
- `Authorization: Bearer <accessToken>`

| 操作 | 方法与路径 | 说明 |
| --- | --- | --- |
| 获取全部任务 | `GET /tasks` | 返回 `{ "tasks": [...] }` |
| 新增任务 | `POST /tasks` | 写入新待办，返回 `201 { "task": {...} }` |
| 更新任务 | `PUT /tasks/{taskId}` | 整条更新任务状态或字段，返回 `200 { "task": {...} }` |
| 删除任务 | `DELETE /tasks/{taskId}` | 删除指定任务，返回 `200 { "deleted": "..." }` |

---

## 四、本地启动与验证方式

### 1. 本地启动静态服务器

在项目目录打开终端，任选以下一种方式启动本地静态服务（推荐使用 HTTP 服务以便 PWA 和浏览器通知正常工作）：

- **VS Code 插件**：右键 `index.html` 选择 **Open with Live Server**。
- **PowerShell / 任意静态服务器**：如 `npx serve .` 或 `python -m http.server 8080`，然后访问 `http://localhost:8080`。

### 2. 推送更新到 GitHub Pages（线上多端同步验证）

如果希望直接在手机和电脑通过线上地址验证：

```bash
git add .
git commit -m "feat: 接入 AWS Cognito 认证与 Lambda 云端多端同步"
git push
```

等待约 30～60 秒后，打开 https://qudu0137-arch.github.io/quick-todo-pwa/（如之前装过旧版 PWA，刷新两次即可由 `sw.js` `v2` 自动更新）。
