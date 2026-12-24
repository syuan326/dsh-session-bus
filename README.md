# dsh-session-bus

为 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 打造的跨会话通信插件，提供点对点信箱、频道广播、会话别名与本地 JSON 持久化存储。

## 功能特性

- **点对点信箱**：支持按 `sessionId` 或可读 `alias` 给其他顶层会话发消息，即使目标会话当前离线也能持久化留存。
- **频道广播**：支持向命名频道（如 `build`、`alerts`、`general`）广播消息，任意会话可按频道订阅拉取。
- **非侵入式设计**：采用信箱拉取模式，不强行打断或唤醒目标会话。
- **本地持久化**：消息与别名原子化写入本地 JSON 文件（默认 `~/.dsh/data/dsh-session-bus.json`，可通过 `storePath` 自定义），重启 DSH 后不丢失。

## 提供工具

| 工具名 | 说明 |
|---|---|
| `session_bus_register` | 为当前会话注册/更新可读别名，或查询当前会话 ID 与存储路径 |
| `session_bus_list` | 列出当前活跃会话、已注册别名、活跃频道及本会话未读私信数 |
| `session_bus_send` | 发送点对点消息（`toSessionId` / `toAlias`）或频道广播（`channel`） |
| `session_bus_inbox` | 读取当前会话私信或指定频道消息，默认仅返回未读并自动标记已读 |
| `session_bus_ack` | 手动标记指定消息 ID 或全部未读私信为已读 |

## 安装方式

在 DSH 的 **Plugins > Add plugin** 中选择本地目录，或使用 `plugin_manager` 安装克隆后的本地目录：

```bash
git clone https://github.com/syuan326/dsh-session-bus.git
```

适用于 DSH `^0.3.0-rc.4`。
