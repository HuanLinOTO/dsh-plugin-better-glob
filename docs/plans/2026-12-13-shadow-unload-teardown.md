# 修复：插件 unload 后存活 shadow 打到死 ctx（dsh-plugin-better-glob 0.2.4）

- 日期：2026-12-13
- 目标树：本机 `~/.dsh/source/current`（`0.3.0-rc.1`）
- 现象：`glob` 调用报 `cannot get required service 「workingDirectory」 in inactive context`
- 影响：插件 shadow 掉内置 `glob` 后，这一次调用整体失败；agent 层注册残留时每次调用都失败，直到重启 `dsh web`

## 根因

两件事叠在一起：

1. **注册的生命周期归属错了。** `shadowAgent()` 把工具和 prompt section 注册进 `agent.ctx`，而这份注册由 agent scope 拥有、**插件 fiber 并不拥有**。插件 unload（配置热更新、禁用）只撤掉该 fiber 的 `agent/created` 监听，agent 层注册会留在原地 —— 上游 `packages/preset/agent-preset/skills/dsh-doc/references/practices.md:19` 明确写了这一点。
2. **留下的注册只会打到死 ctx。** 工具定义在 `apply` 时捕获了插件 fiber 的 ctx（`defineBetterGlobTool(ctx, caps)`），而 `runRipgrep` 用它属性式读取 `ctx.workingDirectory`（`packages/fs/tool-fs-search/src/search-core.ts:299`）。fiber unload 后其 `committed` 被清空（`vendor/cordis/src/fiber.ts:759`），`locate()` 于是返回「声明方存在但 impl 为空」，由 `vendor/cordis/src/reflect.ts:211` 抛出 inactive context 这句文案。

判据澄清：这句文案**不是**「没注入该服务」（那是 without inject，0.2.1-rc.1 已修过一轮），而是「访问者所属 fiber 已不在活跃态」。`ctx.get()` 非 strict，provider 非 ACTIVE 时返回 undefined 而不抛，所以只有属性式访问会炸。

## 行动

1. `src/index.ts`：
   - 保留模块级 `shadowed: WeakMap<Agent, () => void>` 做跨代簿记：新一次 `apply` 的 resync 先撤掉上一代 shadow，再按新配置注册。
   - 新增每代 `owned: Map<Agent, () => void>`，并在 `apply` 末尾用 `ctx.effect(() => () => ...)` 把本代所有注册还给 fiber 生命周期：unload 时撤销，agent 回落到内置 `glob`，而不是留一个读死 ctx 的工具。
   - 撤销时以 `shadowed.get(agent) === dispose` 做身份校验，避免误删下一代刚注册的条目。
2. `src/tool.ts`：执行期服务解析改为 `const scope = exec.agent?.ctx ?? ctx`，`runRipgrep` 与 `trySaveFormattedResult` 都用它。这样某次调用若在插件 unload 时已经在飞（注册已撤、调用未完），读的是调用自身存活的 agent scope，而不是已死的插件 ctx；无 agent 的 headless 派发本来就解析不到 agent 目录，行为不变。
3. `tests/shadow.spec.ts`：新增两条回归 —— fiber 卸载后 agent 回落到内置工具；重新挂载后不叠加注册。

## 验证

- `pnpm test`：6 文件 / 47 tests 全绿
- 回归有效性：临时注释掉 `ctx.effect` teardown 后两条新测试均失败（回落到 built-in glob 的断言拿到 shadow 描述），恢复后全绿
- `pnpm typecheck`：无错
- `pnpm run build`：`lib/index.js` 含 `exec.agent?.ctx ?? ctx` 与 `better-glob shadows`
- `pnpm typecheck:tests`：**基线即失败**（`tests/session-data.ts` 的 session 类型在 `0.3.0-alpha.1` 与 `0.3.0-rc.1` 之间漂移，`tests/shadow.spec.ts:44` 的 agent 断言早于本次改动），非本次引入，未处理

## 未做

- 未改上游 `tool-fs-search` / cordis：本插件只修自己的注册生命周期，不动依赖源码。
- 未动 `typecheck:tests` 的基线失败：属 relink 目标与 peer 版本的另一件事。