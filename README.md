# dsh-next-prompt

**简体中文** | [English](README.en.md)

[![npm](https://img.shields.io/npm/v/dsh-next-prompt)](https://www.npmjs.com/package/dsh-next-prompt)
[![test](https://github.com/Tleon-H/dsh-next-prompt/actions/workflows/test.yml/badge.svg)](https://github.com/Tleon-H/dsh-next-prompt/actions/workflows/test.yml)

DeepSeek Harness（DSH）桌面端插件，给输入框加两个小功能：

- **→ / Tab：采纳建议的下一句。** Agent 回答完后，输入框里出现一条浅灰色的提示词，是根据最近的对话猜你接下来想说的话。按 `Tab` 或 `→` 填进草稿。
- **↑ / ↓：翻看发送过的内容。** 输入框为空时按 `↑`，填入这个会话里你上一次发出的消息；接着按 `↑` 往更早翻，按 `↓` 往回翻。

两者都**只填进输入框，不会自动发送**。

![演示：回答结束后出现灰字，按 Tab 采纳；输入框为空时按 ↑ / ↓ 翻看发送过的内容](https://raw.githubusercontent.com/Tleon-H/dsh-next-prompt/main/assets/demo.gif)

<sub>示意动画，实际样式以你的 DSH 主题为准。</sub>

> 本插件原名 `dsh-prompt-prefill`，0.5.0 起改名为 `dsh-next-prompt`。装过旧版的话，先 `dsh plugin --profile desktop remove dsh-prompt-prefill`，再按下面的方法安装新版。

## 官方输入框适配

0.6.2 对照以下官方 npm 发行包核对了内置输入框、快捷键、会话和设置接口。桌面端和第三方主题的实际布局可能不同。

| DSH 发行包 | 建议显示 | ↑ / ↓ 翻阅历史 |
| --- | --- | --- |
| 0.3.0-rc.5、0.4.0-rc.1 | 使用官方占位提示槽，宿主决定何时显示 | 由 DSH 管理，仅翻阅当前已加载的历史。光标需在末尾且没有选区 |
| 0.2.2-rc.5 | 使用已修正定位的灰字浮层 | 插件读取本会话的发送历史。多行消息需将光标移至开头（↑）或末尾（↓） |

此前版本曾在 DSH 桌面端 0.2.1-rc.3、0.2.1-rc.2 和 0.2.0-rc.2 上测试。运行 DSH 时请遵循对应发行包的 Node.js 要求。

## 安装

```powershell
dsh plugin --profile desktop add dsh-next-prompt
```

DSH 0.2.1 起，装完不用重启，DSH 开着时直接运行命令就行，插件马上生效。更早的版本装完要**完全退出 DSH（包括托盘图标）再重新打开**，安装前最好也先退出 DSH，否则命令会等待它释放文件锁。

- 想用仓库最新代码：`dsh plugin --profile desktop add github:Tleon-H/dsh-next-prompt`
- 用网页版 DSH：把 `--profile desktop` 换成你自己的 profile（通常是 `--profile web`）
- 更新：先 `remove` 再重新 `add`（0.2.1 之前的 DSH 还要重启）
- 卸载：`dsh plugin --profile desktop remove dsh-next-prompt`

## 用法

- 回答结束且输入框为空时，几秒内出现灰字；按 `Tab` / `→` 采纳，按 `Escape` 关闭，开始打字时灰字自动隐藏。
- 只是打开或翻看会话不会调用模型；Agent 回答中、上一轮出错或被中止时也不会生成。
- 关掉 DSH 再打开、切回某个会话时，只要之后没有新的对话，上次的灰字还在（不会重新调用模型）。按 `Escape` 关掉的不会再出现。
- 对话没有明显下一步时，模型可能不给建议，这时不显示灰字。
- 带修饰键的组合键、输入法组字、输入框没有焦点时，插件不拦截按键。

## 配置

在 DSH 的「插件」页打开本插件，点开 next-prompt 这一行，就能直接改下面这些配置，保存后立即生效，不用重装或重启。也可以写在 [cordis.patch.yml](cordis.patch.yml) 里。常用的几项：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭后停止生成新建议和读取历史。DSH 自带的历史翻阅仍然可用 |
| `provider` / `model` | `''` | 固定用来生成提示词的模型，两项都填才生效；留空则跟随当前会话 |
| `timeoutMs` | `20000` | 单次生成超时（毫秒） |
| `maxRecentTurns` | `3` | 发给模型的最近消息条数 |
| `persistSuggestions` | `true` | 把每个会话最近一条灰字存到 `~/.dsh/plugin-data/dsh-next-prompt/suggestions.json`，重开 DSH 后还原；关掉则只保留在内存里 |

使用官方共享设置时，关闭开关会收起灰字并让出按键。没有共享设置时，已显示的建议可按 `Esc` 关闭。其余配置项见 `cordis.patch.yml` 里的注释。

插件复用你在 DSH 里配好的模型和密钥，本身不需要任何凭据。如果当前模型带思考、比较慢，或者装了会自动切换模型的插件，建议固定一个响应快、不带思考的模型，例如：

```yaml
        provider: 'deepseek'
        model: 'deepseek-flash'
```

发给模型的只有最近几条对话的文字，常见格式的密钥和 token 会先被替换成「[已隐藏]」，但不能保证识别所有敏感信息。

## 注意事项

- 建议很长时可能显示不全，采纳后仍是完整内容。输入框有附件、正在提交、菜单打开或建议未显示时，插件不会采纳。
- 改动翻出的内容后，`↑` / `↓` 恢复成移动光标。在最近一条上按 `↓` 会清空输入框。
- 只恢复文字，不恢复图片附件。
- 不要和其他同样拦截 `Tab` / `→` / `↑` / `↓` 的插件同时安装，见[同类插件](docs/similar-plugins.md)。

## 更多文档

- [排查与诊断](docs/troubleshooting.md)：不出灰字时怎么查
- [开发者文档](docs/development.md)：工作原理、踩过的坑、测试
- [更新日志](CHANGELOG.md)

个人维护的小项目。觉得好用的话，欢迎到 [GitHub](https://github.com/Tleon-H/dsh-next-prompt) 点个 ⭐，这是我知道有人在用的唯一方式；遇到问题或有想法，欢迎提 [issue](https://github.com/Tleon-H/dsh-next-prompt/issues)，但不保证及时回复。

## License

MIT
