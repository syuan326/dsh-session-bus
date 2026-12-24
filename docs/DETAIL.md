# 跨会话通信总线 (Session bus)

为 DeepSeek Harness 中彼此独立的顶层会话提供轻量、非侵入式的跨会话通信能力，支持点对点信箱与频道广播，并将消息与会话别名持久化到本地 JSON 文件。

## 提供工具

- **`session_bus_register`**：为当前会话注册或更新可读别名（如 `frontend`、`backend`、`ops`），方便其他会话按别名寻址。
- **`session_bus_list`**：列出当前活跃会话、已注册别名、活跃频道及当前会话的未读消息数。
- **`session_bus_send`**：向指定会话（支持 `sessionId` 或 `alias`）发送点对点消息，或向指定频道（`channel`）广播消息。
- **`session_bus_inbox`**：读取发给当前会话的私信或指定频道的消息，支持仅看未读与自动标记已读。
- **`session_bus_ack`**：手动标记指定消息 ID 或全部未读私信为已读。

## 存储与限制

- 数据默认保存在当前 Profile 目录下的 `data/dsh-session-bus.json`（若未设置 `DSH_PROFILE_DIR`，则回退到 `~/.dsh/dsh-session-bus.json`）。
- 采用信箱拉取模式，发送消息不会强行打断或唤醒目标会话。
- 默认保留最近 500 条消息，超出时自动淘汰最旧记录。
