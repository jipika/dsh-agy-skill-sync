// dsh-agy-skill-sync — host 半边（FR-005/007/009，EC-001/003/005/006）
//
// 每个 agent/pre-step（任何模型调用前）读会话的 agentPreset 投影，
// 模式或源指纹变化时把该模式的 DSH 文件系统技能同步进 agy 技能根，
// 再 fire-and-forget 触发 dsh-agy-link 的池镜像。全程兜错：同步失败
// 只记日志，绝不阻断对话步（EC-006）。
//
// 依赖全部软取：sessionProjections 缺失退 header；webServer 缺失只丢
// HTTP 面；agy-link 缺失只丢池镜像。挂载 = profile bundles + link 依赖。
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadConfig } from "./config.js";
import { sync, readManifest } from "./syncer.js";
import { mirrorPool } from "./agy-link.js";

export const name = "dsh-agy-skill-sync";
// 只硬依赖 webServer；sessionProjections/sessions 全程软取（ctx.get），
// 缺失时退 header / 手动模式，不阻塞插件激活。
export const inject = ["webServer"];

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url)) + "/..";
const log = (...a) => console.log("[dsh-agy-skill-sync]", ...a);

const RUNTIME_ONLY_NOTE =
	"运行时注册的技能（如 dsh-comfyui-workflows、office 系列）没有文件目录，本方案不覆盖；" +
	"需要时另行导出（见 spec Out of Scope）。";

export function apply(ctx) {
	const { config, problems } = loadConfig(PLUGIN_DIR);
	for (const p of problems) log("config problem:", p);
	log(`loaded: presets=${Object.keys(config.presetRoots).join(",")} target=${config.targetRoot}`);

	let lastReport = null;
	let lastPreset = null;

	const sessionsSvc = () => ctx.get("sessions");
	const projections = () => ctx.get("sessionProjections");

	/** 投影正解 + header 兜底（EC-001：投影明确 null 不退 header）。 */
	function presetOf(session) {
		const proj = projections();
		if (proj && typeof proj.stateOf === "function" && session) {
			try {
				const v = proj.stateOf(session, "agentPreset");
				if (v !== undefined) return v; // null 也是明确值 → fallback 路径
			} catch (e) {
				log("projection read failed:", String(e?.message ?? e));
			}
		}
		return session?.header?.agentPreset ?? null;
	}

	function sessionById(id) {
		const svc = sessionsSvc();
		if (!svc || typeof id !== "string" || id === "") return null;
		try {
			if (typeof svc.get === "function") return svc.get(id) ?? null;
			if (typeof svc.values === "function") {
				for (const s of svc.values()) if (s?.header?.id === id) return s;
			}
		} catch {}
		return null;
	}

	async function runSync(presetId, { force = false, source = "manual" } = {}) {
		const report = await sync(config, presetId, { force });
		lastReport = { ...report, source };
		lastPreset = report.preset;
		if (report.error) {
			log(`sync error (${source}):`, report.error);
		} else if (report.noop) {
			// 零写入，池镜像也不必触发
		} else {
			log(`synced preset=${report.preset}${report.fallback ? " (fallback)" : ""} copied=${report.copied.length} removed=${report.removed.length} skipped=${report.skipped.length}`);
			if (config.agyPoolMirror) {
				const m = mirrorPool(log);
				if (!m.triggered) log("pool mirror degraded:", m.reason);
			}
		}
		return report;
	}

	// ── trigger：agent/pre-step（FR-005）────────────────────────────
	ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
		const decisionPromise = next();
		try {
			const session = agent?.session ?? null;
			const presetId = presetOf(session);
			// 模式没变时 syncer 内部还有指纹幂等兜底；这里先做廉价短路。
			const work = runSync(presetId, { source: "pre-step" });
			const timeout = new Promise((resolve) =>
				setTimeout(() => resolve({ error: "sync timeout (deferred to next step)", timedOut: true }), config.syncTimeoutMs).unref?.());
			const raced = await Promise.race([work, timeout]);
			if (raced?.timedOut) log("sync exceeded budget; step proceeds, sync finishes in background");
			if (signal?.aborted) return decisionPromise;
		} catch (e) {
			log("pre-step sync failed (step unaffected):", String(e?.message ?? e));
		}
		return decisionPromise;
	});

	// ── HTTP 面（FR-007）────────────────────────────────────────────
	ctx.inject(["webServer"], (wctx) => {
		ctx.effect(
			() =>
				wctx.webServer.register({
					kind: "prefix",
					path: "/plugins/dsh-agy-skill-sync",
					handler: async (req, res) => {
						const url = new URL(req.url ?? "/", "http://localhost");
						const path = url.pathname.replace(/\/$/, "");
						const reply = (code, doc) => {
							res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
							res.end(JSON.stringify(doc));
						};
						try {
							if (req.method === "GET" && (path === "/plugins/dsh-agy-skill-sync" || path === "/plugins/dsh-agy-skill-sync/state")) {
								const manifest = readManifest(config.targetRoot);
								reply(200, {
									ok: true,
									config: {
										presetRoots: config.presetRoots,
										fallbackPreset: config.fallbackPreset,
										targetRoot: config.targetRoot,
										maxSkillBytes: config.maxSkillBytes,
										excludeNames: config.excludeNames,
									},
									lastPreset,
									lastReport,
									manifest,
									runtimeOnlyNote: RUNTIME_ONLY_NOTE,
								});
								return;
							}
							if (req.method === "POST" && path === "/plugins/dsh-agy-skill-sync/run") {
								let body = {};
								try {
									const chunks = [];
									for await (const c of req) chunks.push(c);
									body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
								} catch {
									reply(400, { ok: false, error: "bad json" });
									return;
								}
								let presetId = typeof body.preset === "string" ? body.preset : null;
								if (!presetId && typeof body.sessionId === "string") {
									presetId = presetOf(sessionById(body.sessionId));
								}
								if (!presetId) presetId = lastPreset ?? config.fallbackPreset;
								const report = await runSync(presetId, { force: body.force === true, source: "http" });
								reply(report.error ? 500 : 200, { ok: !report.error, report });
								return;
							}
							reply(404, { ok: false, error: "unknown route" });
						} catch (e) {
							reply(500, { ok: false, error: String(e?.message ?? e) });
						}
					},
				}),
		);
	});

	log("mounted (pre-step trigger + /plugins/dsh-agy-skill-sync/{state,run})");
}