# Lyra · 让我们撰写心声

> 一个本地优先的散文写作平台。纯静态 HTML/CSS/JS，零构建、零依赖，断网也能写。
>
> **在线使用**：https://lyra.starrykwai.com

---

## 这是什么

Lyra 是一张安静的书桌。打开就能写，停手半秒自动保存，稿子存在你自己的浏览器里。写完的作品挂在一面「作品墙」上，可以导出、打印，也可以推到 GitHub 生成只读页分享给别人。

---

## 快速开始

### 写作
1. 打开 [lyra.starrykwai.com](https://lyra.starrykwai.com) → 点「写作台」
2. 直接写。不用建项目、不用起标题，停手半秒自动保存
3. 选中文字弹出格式工具条（加粗、斜体、标题、引用），不懂 Markdown 也能排版

### 分享
写作台 →「导出」→ 全量 ZIP / 单篇 Markdown / 打印 PDF

### 同步到 GitHub（可选）
写作台 → 顶栏「仓库」→ 填 `StarryKwai/lyra`、路径 `lyra` → 保存。之后「推送」上传、「拉取」下载。

---

## 技术说明

- **纯静态**：无框架、无构建、无 node_modules。`node server.mjs` 即可本地跑
- **本地优先**：所有稿件存 IndexedDB，不上传、不中转，断网可写
- **块模型**：每篇作品由若干块（段落/标题/引用/注释/分隔线）组成，存为 `library.json` + `works/*.md`
- **Markdown 兼容**：正文即 Markdown，导出/同步/只读页全链路可读
- **四主题**：晴昼 / 雨暮 / 夜阑 / 纸墨，浅深两套封面
- **全屏模式**：F11 或命令面板，沉浸写作
- **响应式**：手机到桌面，侧栏自适应抽屉

### 仓库结构

```
├── index.html          首页（封面 + 作品墙）
├── write.html          写作台
├── works.html          作品页
├── read.html           只读页（?repo=owner/repo 读取 GitHub 数据仓）
├── guide.html          使用说明
├── app.js              核心逻辑（块编辑器、IndexedDB、同步）
├── styles.css          主样式
├── theme.css           四主题
├── nav.css / nav.js    顶栏
├── landing.css / landing.js  封面
├── read.css / read.js  只读页
├── sync.js             GitHub 同步
├── server.mjs          本地开发服务器
└── lyra/               数据目录（library.json + works/*.md）
```

---

## License

内容版权归作者所有。平台代码随意使用。正文字体使用 [MiSans](https://hyperos.mi.com/font/)（小米，免费商用）。
