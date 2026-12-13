// dsh-agy-skill-sync — 同步核心（FR-002/003/004/008，EC-002/005）
// 单向只读投影：源技能根只读；目标根按管理清单差集清理；指纹幂等；原子替换。
import {
	existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync,
	statSync, lstatSync, rmSync, renameSync, cpSync, mkdtempSync,
} from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { SKILL_NAME_RE, SENSITIVE_NAME_RE, isExcluded } from "./config.js";

export const MANIFEST_NAME = ".dsh-skill-sync.json";
const LOCK_NAME = ".dsh-skill-sync.lock";
// agy-link 的生态镜像会整目录搬 skills/：把清单/锁也排除掉，
// 隔离槽里不留陈旧清单（它们的技能面由主账号镜像唯一决定）。
export const SYNC_ARTIFACT_NAMES = [MANIFEST_NAME, LOCK_NAME];

// ── 收集与过滤 ──────────────────────────────────────────────────────

/**
 * 遍历一个技能目录，产出相对路径→{size,mtimeMs} 清单。
 * 跳过敏感名/排除名；累计字节超 maxBytes 返回 {oversize:true}。
 * 符号链接不跟随（安全：技能根内的外链不搬）。
 */
function walkSkill(dir, excludeNames, maxBytes) {
	const files = new Map();
	let total = 0;
	const stack = [""];
	while (stack.length) {
		const rel = stack.pop();
		const abs = rel === "" ? dir : join(dir, rel);
		let entries;
		try {
			entries = readdirSync(abs, { withFileTypes: true });
		} catch {
			return { oversize: false, files, error: `unreadable: ${abs}` };
		}
		for (const ent of entries) {
			const name = ent.name;
			if (SENSITIVE_NAME_RE.test(name) || isExcluded(name, excludeNames)) continue;
			const childRel = rel === "" ? name : `${rel}/${name}`;
			const childAbs = join(dir, childRel);
			let st;
			try {
				st = lstatSync(childAbs);
			} catch { continue; }
			if (st.isSymbolicLink()) continue; // 外链不搬，记在 skipped 细节里可选
			if (st.isDirectory()) {
				stack.push(childRel);
			} else if (st.isFile()) {
				total += st.size;
				if (total > maxBytes) return { oversize: true, files: null };
				files.set(childRel, { size: st.size, mtimeMs: Math.round(st.mtimeMs) });
			}
		}
	}
	return { oversize: false, files };
}

/**
 * 按映射顺序收集全部技能（后根覆盖前根，FR-002）。
 * 返回 {skills: Map<name,{srcRoot,files,fingerprint}>, skipped[], conflicts[]}
 */
export function collectSkills(roots, config) {
	const skills = new Map();
	const skipped = [];
	const conflicts = [];
	for (const root of roots) {
		if (!existsSync(root)) {
			skipped.push({ name: `(root) ${root}`, reason: "root missing" });
			continue;
		}
		let entries;
		try {
			entries = readdirSync(root, { withFileTypes: true });
		} catch (e) {
			skipped.push({ name: `(root) ${root}`, reason: `unreadable: ${String(e?.message ?? e)}` });
			continue;
		}
		for (const ent of entries) {
			const name = ent.name;
			if (name.startsWith(".")) continue; // 管理清单/锁文件/隐藏目录
			if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
			const dir = join(root, name);
			let realDir = dir;
			if (ent.isSymbolicLink()) {
				// 技能根内软链入口（本机惯例：modsearch 类）：跟随到真实目录再搬内容。
				try {
					const st = statSync(dir);
					if (!st.isDirectory()) continue;
				} catch { continue; }
			}
			if (!SKILL_NAME_RE.test(name)) {
				skipped.push({ name, reason: "invalid skill name (kebab-case required)" });
				continue;
			}
			if (!existsSync(join(realDir, "SKILL.md"))) {
				skipped.push({ name, reason: "no SKILL.md" });
				continue;
			}
			const walked = walkSkill(realDir, config.excludeNames, config.maxSkillBytes);
			if (walked.oversize) {
				skipped.push({ name, reason: `exceeds maxSkillBytes (${config.maxSkillBytes})` });
				continue;
			}
			if (walked.error) {
				skipped.push({ name, reason: walked.error });
				continue;
			}
			if (!walked.files.has("SKILL.md")) {
				skipped.push({ name, reason: "SKILL.md filtered out" });
				continue;
			}
			const fingerprint = fingerprintOf(name, walked.files);
			if (skills.has(name)) {
				conflicts.push({ name, winner: root, loser: skills.get(name).srcRoot });
			}
			skills.set(name, { srcRoot: root, dir: realDir, files: walked.files, fingerprint });
		}
	}
	return { skills, skipped, conflicts };
}

function fingerprintOf(name, files) {
	const h = createHash("sha256");
	h.update(name);
	for (const [rel, meta] of [...files.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
		h.update(`\0${rel}\0${meta.size}\0${meta.mtimeMs}`);
	}
	return h.digest("hex").slice(0, 32);
}

// ── 管理清单 ────────────────────────────────────────────────────────

export function readManifest(targetRoot) {
	const file = join(targetRoot, MANIFEST_NAME);
	try {
		const doc = JSON.parse(readFileSync(file, "utf8"));
		if (doc && doc.version === 1 && doc.skills && typeof doc.skills === "object") return doc;
	} catch {}
	return null;
}

function writeManifest(targetRoot, manifest) {
	const file = join(targetRoot, MANIFEST_NAME);
	const tmp = `${file}.tmp-${randomBytes(4).toString("hex")}`;
	writeFileSync(tmp, JSON.stringify(manifest, null, 2));
	renameSync(tmp, file);
}

// ── 单飞锁（EC-005：进程内 + 跨进程）────────────────────────────────

let inFlight = null;

/** 跨进程锁：O_EXCL 创建；陈旧锁（>120s 或持有 pid 已死）可抢占。 */
function acquireFileLock(targetRoot) {
	const file = join(targetRoot, LOCK_NAME);
	mkdirSync(targetRoot, { recursive: true });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx" });
			return file;
		} catch (e) {
			if (e.code !== "EEXIST") throw e;
			let stale = false;
			try {
				const doc = JSON.parse(readFileSync(file, "utf8"));
				if (Date.now() - (doc.at ?? 0) > 120_000) stale = true;
				else if (typeof doc.pid === "number") {
					try { process.kill(doc.pid, 0); } catch { stale = true; }
				}
			} catch { stale = true; }
			if (stale) { rmSync(file, { force: true }); continue; }
			return null; // 别人在跑
		}
	}
	return null;
}

// ── 主同步 ──────────────────────────────────────────────────────────

/**
 * sync(config, presetId, {force}) → 报告。
 * 幂等：模式+全量指纹与上次清单一致且目标完好 → 零写入（FR-008/SC-003）。
 * 清理：只删上次清单有、本次没有的目录（FR-003）；清单外一律不动。
 */
export async function sync(config, presetId, opts = {}) {
	if (inFlight) return inFlight; // 后到者合并：拿同一个结果
	inFlight = doSync(config, presetId, opts).finally(() => { inFlight = null; });
	return inFlight;
}

async function doSync(config, presetId, opts) {
	const { resolvePreset } = await import("./config.js");
	const resolved = resolvePreset(config, presetId);
	const targetRoot = config.targetRoot;
	const report = {
		preset: resolved.preset,
		requested: resolved.requested ?? presetId ?? null,
		fallback: resolved.fallback,
		syncedAt: new Date().toISOString(),
		copied: [], removed: [], unchanged: [],
		skipped: [], conflicts: [],
		noop: false, error: null,
	};

	let lockFile = null;
	try {
		lockFile = acquireFileLock(targetRoot);
		if (!lockFile) {
			report.error = "another sync in progress (cross-process lock)";
			return report;
		}

		const { skills, skipped, conflicts } = collectSkills(resolved.roots, config);
		report.skipped = skipped;
		report.conflicts = conflicts;

		const prev = readManifest(targetRoot);
		const nextSkillMeta = {};
		for (const [name, s] of skills) nextSkillMeta[name] = { srcRoot: s.srcRoot, fingerprint: s.fingerprint };

		// 幂等判定：同模式、同技能集指纹、目标目录都还在 → 零写入。
		if (!opts.force && prev && prev.preset === resolved.preset) {
			const prevNames = Object.keys(prev.skills).sort();
			const nextNames = Object.keys(nextSkillMeta).sort();
			const sameSet = prevNames.length === nextNames.length && prevNames.every((n, i) => n === nextNames[i]);
			const sameFp = sameSet && nextNames.every((n) => prev.skills[n]?.fingerprint === nextSkillMeta[n].fingerprint);
			const intact = sameFp && nextNames.every((n) => existsSync(join(targetRoot, n, "SKILL.md")));
			if (intact) {
				report.noop = true;
				report.unchanged = nextNames;
				return report;
			}
		}

		mkdirSync(targetRoot, { recursive: true });
		const staging = mkdtempSync(join(tmpdir(), "agy-skill-sync-"));
		try {
			// 组装到临时目录，再逐技能原子替换。
			for (const [name, s] of skills) {
				const stageDir = join(staging, name);
				cpSync(s.dir, stageDir, {
					recursive: true,
					filter: (src) => {
						const rel = relative(s.dir, src);
						if (rel === "") return true;
						const base = rel.split("/").pop();
						if (SENSITIVE_NAME_RE.test(base) || isExcluded(base, config.excludeNames)) return false;
						try { if (lstatSync(src).isSymbolicLink()) return false; } catch { return false; }
						return true;
					},
				});
				const dst = join(targetRoot, name);
				const backup = `${dst}.old-${randomBytes(4).toString("hex")}`;
				let hadOld = existsSync(dst);
				if (hadOld) renameSync(dst, backup);
				try {
					renameSync(stageDir, dst);
					report.copied.push(name);
				} catch (e) {
					if (hadOld) renameSync(backup, dst); // 回滚
					throw e;
				}
				if (hadOld) rmSync(backup, { recursive: true, force: true });
			}
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}

		// 差集清理：只动上次清单所辖（FR-003）。
		if (prev) {
			for (const name of Object.keys(prev.skills)) {
				if (!skills.has(name)) {
					const dst = join(targetRoot, name);
					if (existsSync(dst)) {
						rmSync(dst, { recursive: true, force: true });
						report.removed.push(name);
					}
				}
			}
		}

		writeManifest(targetRoot, {
			version: 1,
			preset: resolved.preset,
			syncedAt: report.syncedAt,
			skills: nextSkillMeta,
			skipped: report.skipped,
			conflicts: report.conflicts,
		});
		return report;
	} catch (e) {
		report.error = String(e?.message ?? e);
		return report;
	} finally {
		if (lockFile) rmSync(lockFile, { force: true });
	}
}