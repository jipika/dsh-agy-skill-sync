// dsh-agy-skill-sync — 配置加载与校验（FR-001）
// 纯 Node 内置模块，零依赖。所有路径展开 ~；映射值必须是绝对/可展开路径列表。
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute, resolve } from "node:path";

export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// 与 dsh-agy-link sync.ts 的 SENSITIVE_NAME_RE 同判据（FR-004）。
export const SENSITIVE_NAME_RE =
	/^(?:\.env(?:\.|$)|antigravity-oauth-token(?:\.bak)?$|\.primary-credential\.json$|id_rsa$|id_ed25519$)|(?:\.pem|\.key)$/i;

export function expandHome(p) {
	if (typeof p !== "string" || p === "") return "";
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return p;
}

const DEFAULTS = {
	presetRoots: {
		standard: ["~/.dsh/skills"],
		writing: ["~/.dsh/skills-writing"],
		video: ["~/.dsh/skills-video", "~/.dsh/skills-comic"],
		cordis: ["~/.dsh/skills", "~/.dsh/skills-cordis"],
	},
	fallbackPreset: "standard",
	targetRoot: "~/.gemini/config/skills",
	maxSkillBytes: 20 * 1024 * 1024,
	excludeNames: ["node_modules", ".git", "out", "tags.db", "*.log", ".dsh-skill-sync.json", ".dsh-skill-sync.lock"],
	syncTimeoutMs: 8000,
	agyPoolMirror: true,
};

/** 校验并归一化配置；返回 {config, problems}。problems 非空时调用方决定降级。 */
export function normalizeConfig(raw) {
	const problems = [];
	const src = raw && typeof raw === "object" ? raw : {};
	const cfg = { ...DEFAULTS, ...src };

	if (!cfg.presetRoots || typeof cfg.presetRoots !== "object" || Array.isArray(cfg.presetRoots)) {
		problems.push("presetRoots must be an object");
		cfg.presetRoots = DEFAULTS.presetRoots;
	}
	const roots = {};
	for (const [preset, list] of Object.entries(cfg.presetRoots)) {
		if (!Array.isArray(list) || list.some((x) => typeof x !== "string" || x.trim() === "")) {
			problems.push(`presetRoots.${preset} must be a non-empty string list`);
			continue;
		}
		roots[preset] = list.map((p) => resolve(expandHome(p.trim())));
	}
	cfg.presetRoots = roots;

	if (typeof cfg.fallbackPreset !== "string" || !(cfg.fallbackPreset in roots)) {
		problems.push("fallbackPreset must name a key of presetRoots");
		cfg.fallbackPreset = "standard" in roots ? "standard" : Object.keys(roots)[0] ?? "";
	}
	cfg.targetRoot = resolve(expandHome(String(cfg.targetRoot ?? DEFAULTS.targetRoot)));
	if (!isAbsolute(cfg.targetRoot)) problems.push("targetRoot must resolve absolute");

	if (!Number.isFinite(cfg.maxSkillBytes) || cfg.maxSkillBytes <= 0) {
		problems.push("maxSkillBytes must be a positive number");
		cfg.maxSkillBytes = DEFAULTS.maxSkillBytes;
	}
	if (!Array.isArray(cfg.excludeNames) || cfg.excludeNames.some((x) => typeof x !== "string")) {
		problems.push("excludeNames must be a string list");
		cfg.excludeNames = DEFAULTS.excludeNames;
	}
	if (!Number.isFinite(cfg.syncTimeoutMs) || cfg.syncTimeoutMs < 500) {
		problems.push("syncTimeoutMs must be >= 500");
		cfg.syncTimeoutMs = DEFAULTS.syncTimeoutMs;
	}
	cfg.agyPoolMirror = cfg.agyPoolMirror !== false;
	return { config: cfg, problems };
}

/** 读插件目录内 config.json；缺失/坏 JSON 回落默认并记问题。 */
export function loadConfig(pluginDir) {
	const file = join(pluginDir, "config.json");
	let raw = {};
	const problems = [];
	if (existsSync(file)) {
		try {
			raw = JSON.parse(readFileSync(file, "utf8"));
		} catch (e) {
			problems.push(`config.json unreadable: ${String(e?.message ?? e)} — defaults used`);
		}
	}
	const norm = normalizeConfig(raw);
	return { config: norm.config, problems: [...problems, ...norm.problems] };
}

/** 模式 → 技能根列表；未知/空模式回落 fallbackPreset 并标注（EC-001）。 */
export function resolvePreset(config, presetId) {
	const id = typeof presetId === "string" && presetId.trim() !== "" ? presetId.trim() : null;
	if (id && id in config.presetRoots) {
		return { preset: id, roots: config.presetRoots[id], fallback: false };
	}
	return {
		preset: config.fallbackPreset,
		roots: config.presetRoots[config.fallbackPreset] ?? [],
		fallback: true,
		requested: id,
	};
}

/** 排除名匹配：精确名或 *.ext 通配（FR-004）。 */
export function isExcluded(name, excludeNames) {
	for (const pat of excludeNames) {
		if (pat.startsWith("*.")) {
			if (name.toLowerCase().endsWith(pat.slice(1).toLowerCase())) return true;
		} else if (name === pat) return true;
	}
	return false;
}