# dsh-agy-skill-sync

把 DSH **当前模式（agent preset）的文件系统技能**单向同步进 agy（Antigravity CLI）的技能根，并经 dsh-agy-link 镜像到全部号池账号。切模式后下一个对话步自动生效，无需手动复制。

## 工作原理

- 触发：`agent/pre-step`（任何模型调用前）读会话的 `agentPreset` 投影（header 仅兜底）。
- 映射（`config.json` 可改）：
  | 模式 | DSH 技能根 |
  |---|---|
  | standard | `~/.dsh/skills` |
  | writing | `~/.dsh/skills-writing` |
  | video | `~/.dsh/skills-video` + `~/.dsh/skills-comic` |
  | cordis | `~/.dsh/skills` + `~/.dsh/skills-cordis` |
  | 未知/读不到 | 回落 standard（state 里标注 fallback） |
- 目标：`~/.gemini/config/skills/<技能名>/`，管理清单 `.dsh-skill-sync.json` 记录所辖集合；**清理只删清单内退场技能，手工放的目录一律不动**。
- 幂等：模式+内容指纹未变 → 零写入。写入走临时目录+原子替换；进程内+跨进程单飞锁。
- 池镜像：同步完成后 fire-and-forget `POST /plugins/agy-link/ecosystem/sync`；agy-link 不在只降级（主根照常）。
- 过滤：敏感文件（.env/私钥/token 等）永不复制；`node_modules`/`.git`/`out`/`tags.db`/`*.log` 排除；单技能超 20 MiB 整体跳过并记录。

## 接口

- `GET /plugins/dsh-agy-skill-sync/state` — 配置、上次报告、清单、runtime-only 提示。
- `POST /plugins/dsh-agy-skill-sync/run` — body `{preset?, sessionId?, force?}`；手动同步/验收用。

## 边界（如实）

- **运行时注册技能不覆盖**（dsh-comfyui-workflows、office 系列等没有文件目录）。
- **生效时机**：agy 每步重扫技能根时为「下一对话步」；若实测有进程缓存则降级为「下一个新 ACP 进程」（见 tasks T011 实测记录）。
- 同步失败只记日志，绝不阻断对话步；超 8s 预算放行，后台补完。
- 技能根里的软链入口会跟随搬内容；技能目录**内部**的软链不搬。

## 测试与验收

```bash
node --test lib/test/syncer.test.js     # 离线单测（临时 fixture，8 项）
node tools/acceptance.mjs               # 在线验收（需已挂载+重启；SC-001..005）
```

## 挂载与回滚

挂载（已完成）：profile `package.json` 加 `"dsh-agy-skill-sync": "link:../../local-plugins/dsh-agy-skill-sync"` + `dsh.profile.bundles` 追加同名 + `node_modules` 软链（`../../../local-plugins/…`）。**生效需重启 DSH（用户自行操作）。**

回滚：
1. profile `package.json` 覆盖备份 `package.json.bak-before-agy-skill-sync-20261128-004457`；
2. 删软链 `~/.dsh/profiles/desktop/node_modules/dsh-agy-skill-sync`；
3. 目标根清理按清单精确删：读 `~/.gemini/config/skills/.dsh-skill-sync.json` 的 skills 键逐个删目录，再删清单本身（手工内容不受影响）；
4. 重启。