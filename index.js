import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const inject = ['tools', 'agents'];

const DEFAULT_MAX_MESSAGES = 500;

function resolveStorePath(config) {
  if (typeof config?.storePath === 'string' && config.storePath.trim()) {
    return path.resolve(config.storePath.trim());
  }
  const baseDir = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh');
  return path.join(baseDir, 'data', 'dsh-session-bus.json');
}

function emptyState() {
  return {
    version: 1,
    aliases: {},
    messages: [],
  };
}

class SessionBusStore {
  constructor(filePath, maxMessages) {
    this.filePath = filePath;
    this.maxMessages = Math.max(50, Number(maxMessages) || DEFAULT_MAX_MESSAGES);
    this.state = null;
    this.queue = Promise.resolve();
  }

  async load() {
    if (this.state) return this.state;
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = {
        version: 1,
        aliases: parsed?.aliases && typeof parsed.aliases === 'object' ? parsed.aliases : {},
        messages: Array.isArray(parsed?.messages) ? parsed.messages : [],
      };
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.warn('[dsh-session-bus] Failed to read store, starting fresh:', err?.message || err);
      }
      this.state = emptyState();
    }
    return this.state;
  }

  async mutate(fn) {
    const run = async () => {
      const state = await this.load();
      const result = await fn(state);
      if (state.messages.length > this.maxMessages) {
        state.messages = state.messages.slice(-this.maxMessages);
      }
      await this.save(state);
      return result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async save(state) {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await fs.rename(tmp, this.filePath);
  }
}

function getCallerSessionId(exec) {
  return exec?.agent?.id || 'unknown-session';
}

function findAliasForSession(aliases, sessionId) {
  for (const [name, entry] of Object.entries(aliases)) {
    if (entry?.sessionId === sessionId) return name;
  }
  return null;
}

function isDirectMatch(msg, sessionId, alias) {
  if (msg.channel) return false;
  if (msg.toSessionId && msg.toSessionId === sessionId) return true;
  if (alias && msg.toAlias && msg.toAlias === alias) return true;
  return false;
}

function isReadBy(msg, sessionId) {
  return Array.isArray(msg.readBy) && msg.readBy.includes(sessionId);
}

function jsonText(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

export function apply(ctx, config = {}) {
  const storePath = resolveStorePath(config);
  const store = new SessionBusStore(storePath, config?.maxMessages);

  ctx.effect(() => {
    const disposers = [];

    disposers.push(
      ctx.tools.register({
        name: 'session_bus_register',
        description: '为当前会话注册或更新可读别名，方便其他会话按别名发送消息；省略 alias 时返回当前会话 ID 与已绑定别名。',
        parameters: {
          type: 'object',
          properties: {
            alias: {
              type: 'string',
              description: '当前会话的可读别名（如 frontend、backend、ops），留空则仅查询当前身份。',
            },
            description: {
              type: 'string',
              description: '可选，说明该会话当前负责的任务或角色。',
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object' },
          render: (_args, value) => jsonText(value),
        },
        async execute(args, exec) {
          const sessionId = getCallerSessionId(exec);
          const rawAlias = typeof args?.alias === 'string' ? args.alias.trim() : '';
          const description = typeof args?.description === 'string' ? args.description.trim() : '';

          if (!rawAlias) {
            const state = await store.load();
            const currentAlias = findAliasForSession(state.aliases, sessionId);
            return {
              sessionId,
              alias: currentAlias,
              description: currentAlias ? state.aliases[currentAlias]?.description || '' : '',
              storePath,
            };
          }

          return store.mutate((state) => {
            // Remove previous alias bound to this session if renamed
            for (const [k, v] of Object.entries(state.aliases)) {
              if (v?.sessionId === sessionId && k !== rawAlias) {
                delete state.aliases[k];
              }
            }
            const entry = {
              sessionId,
              alias: rawAlias,
              description,
              updatedAt: new Date().toISOString(),
            };
            state.aliases[rawAlias] = entry;
            return {
              ok: true,
              ...entry,
            };
          });
        },
      }),
    );

    disposers.push(
      ctx.tools.register({
        name: 'session_bus_list',
        description: '列出当前活跃会话、已注册别名、活跃频道以及当前会话的未读私信数。',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object' },
          render: (_args, value) => jsonText(value),
        },
        async execute(_args, exec) {
          const selfId = getCallerSessionId(exec);
          const state = await store.load();
          const selfAlias = findAliasForSession(state.aliases, selfId);
          const liveAgents = ctx.agents.list();

          const activeSessions = liveAgents.map((agent) => {
            const alias = findAliasForSession(state.aliases, agent.id);
            return {
              sessionId: agent.id,
              alias,
              description: alias ? state.aliases[alias]?.description || '' : '',
              isSelf: agent.id === selfId,
            };
          });

          const channelCounts = {};
          let unreadDirect = 0;
          for (const msg of state.messages) {
            if (msg.channel) {
              channelCounts[msg.channel] = (channelCounts[msg.channel] || 0) + 1;
            } else if (isDirectMatch(msg, selfId, selfAlias) && !isReadBy(msg, selfId)) {
              unreadDirect += 1;
            }
          }

          return {
            self: { sessionId: selfId, alias: selfAlias },
            unreadDirect,
            activeSessions,
            registeredAliases: Object.values(state.aliases),
            channels: Object.entries(channelCounts).map(([name, messageCount]) => ({
              name,
              messageCount,
            })),
            totalStoredMessages: state.messages.length,
          };
        },
      }),
    );

    disposers.push(
      ctx.tools.register({
        name: 'session_bus_send',
        description: '向指定会话（通过 toSessionId 或 toAlias）发送点对点消息，或向指定频道（channel）广播消息。',
        parameters: {
          type: 'object',
          properties: {
            toSessionId: {
              type: 'string',
              description: '目标会话 ID（与 toAlias、channel 三选一）。',
            },
            toAlias: {
              type: 'string',
              description: '目标会话别名（与 toSessionId、channel 三选一）。',
            },
            channel: {
              type: 'string',
              description: '广播频道名，如 build、alerts（与 toSessionId、toAlias 三选一）。',
            },
            topic: {
              type: 'string',
              description: '可选，消息主题。',
            },
            body: {
              type: 'string',
              description: '消息正文内容。',
            },
            priority: {
              type: 'string',
              enum: ['normal', 'urgent'],
              description: '消息优先级，默认 normal。',
            },
            replyTo: {
              type: 'string',
              description: '可选，回复的原消息 ID。',
            },
          },
          required: ['body'],
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object' },
          render: (_args, value) => jsonText(value),
        },
        async execute(args, exec) {
          const fromSessionId = getCallerSessionId(exec);
          const toSessionId = typeof args?.toSessionId === 'string' ? args.toSessionId.trim() : '';
          const toAlias = typeof args?.toAlias === 'string' ? args.toAlias.trim() : '';
          const channel = typeof args?.channel === 'string' ? args.channel.trim() : '';
          const topic = typeof args?.topic === 'string' ? args.topic.trim() : '';
          const body = typeof args?.body === 'string' ? args.body : '';
          const priority = args?.priority === 'urgent' ? 'urgent' : 'normal';
          const replyTo = typeof args?.replyTo === 'string' ? args.replyTo.trim() : '';

          if (!body.trim()) {
            throw new Error('body 不能为空');
          }
          if (!toSessionId && !toAlias && !channel) {
            throw new Error('必须指定 toSessionId、toAlias 或 channel 之一');
          }

          return store.mutate((state) => {
            const fromAlias = findAliasForSession(state.aliases, fromSessionId);
            let resolvedToSessionId = toSessionId || null;
            let resolvedToAlias = toAlias || null;

            if (!channel && toAlias && state.aliases[toAlias]) {
              resolvedToSessionId = state.aliases[toAlias].sessionId;
            } else if (!channel && toSessionId && !toAlias) {
              resolvedToAlias = findAliasForSession(state.aliases, toSessionId);
            }

            const message = {
              id: `msg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
              createdAt: new Date().toISOString(),
              fromSessionId,
              fromAlias,
              toSessionId: channel ? null : resolvedToSessionId,
              toAlias: channel ? null : resolvedToAlias,
              channel: channel || null,
              topic,
              body,
              priority,
              replyTo: replyTo || null,
              readBy: [fromSessionId],
            };

            state.messages.push(message);

            return {
              ok: true,
              message,
              targetOnline: message.toSessionId ? Boolean(ctx.agents.get(message.toSessionId)) : null,
            };
          });
        },
      }),
    );

    disposers.push(
      ctx.tools.register({
        name: 'session_bus_inbox',
        description: '读取当前会话收到的私信，或读取指定频道的消息。默认仅返回未读消息并自动标记已读。',
        parameters: {
          type: 'object',
          properties: {
            channel: {
              type: 'string',
              description: '可选，指定读取某个频道的消息；省略则读取发给当前会话的私信。',
            },
            unreadOnly: {
              type: 'boolean',
              description: '是否仅返回未读消息，默认 true。',
            },
            markRead: {
              type: 'boolean',
              description: '读取后是否自动将返回的消息标记为当前会话已读，默认 true。',
            },
            limit: {
              type: 'integer',
              description: '最多返回条数（1–100），默认 20。',
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object' },
          render: (_args, value) => jsonText(value),
        },
        async execute(args, exec) {
          const selfId = getCallerSessionId(exec);
          const channel = typeof args?.channel === 'string' ? args.channel.trim() : '';
          const unreadOnly = args?.unreadOnly !== false;
          const markRead = args?.markRead !== false;
          const limit = Math.min(100, Math.max(1, Number(args?.limit) || 20));

          return store.mutate((state) => {
            const selfAlias = findAliasForSession(state.aliases, selfId);
            const matched = state.messages.filter((msg) => {
              const scopeOk = channel
                ? msg.channel === channel
                : isDirectMatch(msg, selfId, selfAlias);
              if (!scopeOk) return false;
              if (unreadOnly && isReadBy(msg, selfId)) return false;
              return true;
            });

            const slice = matched.slice(-limit);
            if (markRead && slice.length > 0) {
              for (const msg of slice) {
                if (!Array.isArray(msg.readBy)) msg.readBy = [];
                if (!msg.readBy.includes(selfId)) {
                  msg.readBy.push(selfId);
                }
              }
            }

            return {
              self: { sessionId: selfId, alias: selfAlias },
              scope: channel ? `channel:${channel}` : 'direct',
              count: slice.length,
              totalMatched: matched.length,
              messages: slice,
            };
          });
        },
      }),
    );

    disposers.push(
      ctx.tools.register({
        name: 'session_bus_ack',
        description: '将指定消息 ID 或当前会话的全部未读私信标记为已读。',
        parameters: {
          type: 'object',
          properties: {
            messageIds: {
              type: 'array',
              items: { type: 'string' },
              description: '要标记已读的消息 ID 列表；省略且 allDirect 为 true 时标记全部未读私信。',
            },
            allDirect: {
              type: 'boolean',
              description: '为 true 时将当前会话的所有未读私信标记为已读。',
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object' },
          render: (_args, value) => jsonText(value),
        },
        async execute(args, exec) {
          const selfId = getCallerSessionId(exec);
          const ids = Array.isArray(args?.messageIds) ? new Set(args.messageIds) : null;
          const allDirect = Boolean(args?.allDirect);

          if ((!ids || ids.size === 0) && !allDirect) {
            throw new Error('请提供 messageIds 或设置 allDirect: true');
          }

          return store.mutate((state) => {
            const selfAlias = findAliasForSession(state.aliases, selfId);
            let markedCount = 0;

            for (const msg of state.messages) {
              const hitById = ids && ids.has(msg.id);
              const hitByAll = allDirect && isDirectMatch(msg, selfId, selfAlias);
              if (hitById || hitByAll) {
                if (!Array.isArray(msg.readBy)) msg.readBy = [];
                if (!msg.readBy.includes(selfId)) {
                  msg.readBy.push(selfId);
                  markedCount += 1;
                }
              }
            }

            return {
              ok: true,
              markedCount,
            };
          });
        },
      }),
    );

    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch {
          // ignore cleanup error
        }
      }
    };
  });
}
