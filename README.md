# dsh-prompt-workshop · 提示词工坊

在 DeepSeek Harness 聊天框里点一下，就得到**可直接用、可直接改**的成品提示词。
面向你的三类工作：文本（优化 / 扩展 / 润色 / 深度解析）、图片（生成 / 编辑 / 素材融合）、视频（分镜 / 画面 / 内容拆解）。

![面板预览](docs/preview.svg)

安装（在 DeepSeek Harness 的插件市场里搜「提示词工坊」，或用命令行）：

```sh
dsh plugin add https://github.com/quark10086/dsh-prompt-workshop/releases/download/v0.1.0/dsh-prompt-workshop-0.1.0.tgz
```

## 怎么用

1. 在输入框里写下你粗粗的想法（中文、口语、半句话都行），**先不要发送**。
2. 点输入框左侧工具栏里的 **优化** 按钮 → 输入框上方弹出面板。
3. 面板里会给出 1~N 个版本（默认 2 个），每个版本都能**直接编辑**：
   - 不满意 → 点「再来一版」，同一条提示词最多 5 版（可在面板设置里改 1~20）；
   - 满意 → 「应用并关闭」写回输入框，或「应用并发送」顺带让助手开工。
4. 左下角可切意图：自动 / 文本 / 图片 / 视频。自动模式下由模型判断，判断错了手点一下即可。

## 它会记住什么

每次生成和每次「应用」都会记一笔到 `~/.dsh/prompt-workshop/`：

| 文件 | 内容 |
|---|---|
| `profile.json` | 意图分布、高频关键词（带衰减，旧词会慢慢退场）、你改写的幅度、最近 40 条采用的提示词 |
| `state.json` | 版本上限、漂移阈值、自定义模型、待确认的漂移、上次运行快照 |
| `templates-override/` | 底层优化后的模板正文 |
| `history.jsonl` | 每次生成 / 应用的流水账 |

画像摘要会随请求一起喂给模型，所以用得越多，产出的提示词越贴近你的口味（科技数码选题、分镜表偏好、素材融合写法等）。

## 漂移确认（改底层模板前的三道闸门）

当你最近的输入特征与上一次快照的差异超过阈值（默认 0.45，可在面板设置里调），面板顶部会出现黄条。点「确认底层优化」后要连过三关：

1. 勾选「我知道这会重写模板」；
2. 等 3 秒倒计时结束再点下一步；
3. 手动输入四个字「确认优化」。

三关都过才会调用模型重写 5 份模板（`core` / `rules-text` / `rules-image` / `rules-video` / `rules-router`），写进 `templates-override/`；随时可「恢复默认模板」。

## 边界（重要）

- **不生图、不生视频**。图片版本给的是可直接执行的中文提示词，点「应用并发送」后由助手调用生图工具（需要你先在 DSH 里配好图片服务商凭证）；视频版本给的是分镜表 / 画面描述 / 拆解，视频生成本身不在 DSH 能力范围内。
- 只碰两处磁盘：插件自己的重写模板与画像数据（`~/.dsh/prompt-workshop/`），以及你在插件目录里手改的源码。不动你其他文件。

## 卸载与回退

- 停用：插件设置页把 `dsh-prompt-workshop` 关掉，或 `plugin_manager` 里 `set_plugin` 关掉 `prompt-workshop`。
- 想清空记忆：删掉 `~/.dsh/prompt-workshop/` 整个目录即可（下次运行自动重建）。

## 开发

```
plugins/dsh-prompt-workshop/
├─ service.js        # Host 半：9 条 HTTP 路由 + 模型调用 + 画像/模板/闸门
├─ client.js         # Client 半：classic script，注册 input.left 按钮与 input.dock 面板
├─ templates/*.md    # 5 份基线模板
├─ cordis.patch.yml  # 加载条目
└─ tests/smoke.mjs   # 离线冒烟测试（假 ctx + 假模型，不联网）
```

改完代码后：

```bash
# 生效：停用再启用该插件条目即可热重载
# 冒烟测试：
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" plugins/dsh-prompt-workshop/tests/smoke.mjs
```

路由：`/plugins/dsh-prompt-workshop/{health,profile,run,feedback,settings,drift/start,drift/resolve,deep-optimize,reset-templates}`。

## 周期强化

插件本身不带定时器；强化靠 DSH 的定时任务（默认两周一次），到点让一个专用会话读画像、判断是否需要调整模板或规则。你可以在定时任务面板里改成任何周期。
