// dsh-agy-skill-sync — 离线单测（T005）
// 全部在临时目录 fixture 上跑，不碰真实技能根。node --test lib/test/syncer.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdirSync, writeFileSync, mkdtempSync, rmSync, existsSync,
	readdirSync, readFileSync, statSync, utimesSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { normalizeConfig, resolvePreset } from "../config.js";
import { sync, readManifest, MANIFEST_NAME } from "../syncer.js";

function fixture() {
	const base = mkdtempSync(join(tmpdir(), "agy-skill-sync-test-"));
	const mk = (root, name, files) => {
		const dir = join(base, root, name);
		mkdirSync(dir, { recursive: true });
		for (const [rel, content] of Object.entries(files)) {
			const p = join(dir, rel);
			mkdirSync(join(p, ".."), { recursive: true });
			writeFileSync(p, content);
		}
		return dir;
	};
	return { base, mk, target: join(base, "target") };
}

function cfgWith(roots, target, extra = {}) {
	const raw = {
		presetRoots: roots,
		targetRoot: target,
		fallbackPreset: Object.keys(roots)[0],
		...extra,
	};
	const { config, problems } = normalizeConfig(raw);
	assert.deepEqual(problems, []);
	return config;
}

function snapshot(dir) {
	const out = new Map();
	const walk = (d, rel) => {
		for (const ent of readdirSync(d, { withFileTypes: true })) {
			const r = rel === "" ? ent.name : `${rel}/${ent.name}`;
			const p = join(d, ent.name);
			if (ent.isDirectory()) walk(p, r);
			else {
				const st = statSync(p);
				out.set(r, `${st.size}:${Math.round(st.mtimeMs)}:${readFileSync(p, "utf8")}`);
			}
		}
	};
	if (existsSync(dir)) walk(dir, "");
	return out;
}

const SKILL = (desc) => ({ "SKILL.md": `---\nname: x\ndescription: ${desc}\n---\nbody ${desc}\n` });

test("映射与 fallback（FR-001, EC-001）", () => {
	const { config } = normalizeConfig({ presetRoots: { standard: ["~/x"], writing: ["~/y"] } });
	assert.equal(resolvePreset(config, "writing").preset, "writing");
	const fb = resolvePreset(config, "cron");
	assert.equal(fb.preset, "standard");
	assert.equal(fb.fallback, true);
	assert.equal(fb.requested, "cron");
	const fbNull = resolvePreset(config, null);
	assert.equal(fbNull.fallback, true);
});

test("覆盖顺序与 conflicts（FR-002, EC-002）", async () => {
	const f = fixture();
	f.mk("rootA", "dup", SKILL("A"));
	f.mk("rootB", "dup", SKILL("B"));
	f.mk("rootB", "solo", SKILL("solo"));
	const config = cfgWith({ p: [join(f.base, "rootA"), join(f.base, "rootB")] }, f.target);
	const r = await sync(config, "p");
	assert.equal(r.error, null);
	assert.equal(readFileSync(join(f.target, "dup", "SKILL.md"), "utf8").includes("body B"), true);
	assert.equal(r.conflicts.length, 1);
	assert.equal(r.conflicts[0].winner, join(f.base, "rootB"));
	rmSync(f.base, { recursive: true, force: true });
});

test("清单差集清理 + 手工目录保留（FR-003, US-004）", async () => {
	const f = fixture();
	f.mk("rootA", "alpha", SKILL("a"));
	f.mk("rootB", "beta", SKILL("b"));
	mkdirSync(join(f.target, "handmade"), { recursive: true });
	writeFileSync(join(f.target, "handmade", "SKILL.md"), "---\nname: handmade\ndescription: mine\n---\nkeep\n");
	const config = cfgWith({ one: [join(f.base, "rootA")], two: [join(f.base, "rootB")] }, f.target);
	await sync(config, "one");
	assert.ok(existsSync(join(f.target, "alpha")));
	const r = await sync(config, "two");
	assert.deepEqual(r.removed, ["alpha"]);
	assert.ok(!existsSync(join(f.target, "alpha")));
	assert.ok(existsSync(join(f.target, "beta")));
	assert.ok(existsSync(join(f.target, "handmade", "SKILL.md"))); // 清单外不动
	rmSync(f.base, { recursive: true, force: true });
});

test("敏感/排除/超限/坏名跳过（FR-004, SC-004）", async () => {
	const f = fixture();
	f.mk("root", "good", { ...SKILL("g"), ".env": "SECRET=1", "key.pem": "x", "notes.log": "x", "node_modules/dep/index.js": "x" });
	f.mk("root", "big", { "SKILL.md": "---\nname: big\ndescription: b\n---\n", "blob.bin": "x".repeat(4096) });
	f.mk("root", "Bad_Name", SKILL("bad"));
	f.mk("root", "noskill", { "README.md": "no skill md" });
	const config = cfgWith({ p: [join(f.base, "root")] }, f.target, { maxSkillBytes: 2048 });
	const r = await sync(config, "p");
	assert.deepEqual(r.copied, ["good"]);
	const reasons = Object.fromEntries(r.skipped.map((s) => [s.name, s.reason]));
	assert.match(reasons["big"], /maxSkillBytes/);
	assert.match(reasons["Bad_Name"], /kebab-case/);
	assert.match(reasons["noskill"], /no SKILL\.md/);
	assert.ok(!existsSync(join(f.target, "good", ".env")));
	assert.ok(!existsSync(join(f.target, "good", "key.pem")));
	assert.ok(!existsSync(join(f.target, "good", "notes.log")));
	assert.ok(!existsSync(join(f.target, "good", "node_modules")));
	rmSync(f.base, { recursive: true, force: true });
});

test("指纹幂等：第二次零写入（FR-008, SC-003）", async () => {
	const f = fixture();
	f.mk("root", "alpha", SKILL("a"));
	const config = cfgWith({ p: [join(f.base, "root")] }, f.target);
	const r1 = await sync(config, "p");
	assert.equal(r1.noop, false);
	const targetSnap = snapshot(f.target);
	const r2 = await sync(config, "p");
	assert.equal(r2.noop, true);
	assert.deepEqual(snapshot(f.target), targetSnap); // 含 mtime 全等
	// 源内容变化 → 不再 noop
	writeFileSync(join(f.base, "root", "alpha", "SKILL.md"), "---\nname: x\ndescription: changed\n---\nnew\n");
	const r3 = await sync(config, "p");
	assert.equal(r3.noop, false);
	assert.deepEqual(r3.copied, ["alpha"]);
	rmSync(f.base, { recursive: true, force: true });
});

test("源只读断言（SC-005）", async () => {
	const f = fixture();
	f.mk("root", "alpha", { ...SKILL("a"), ".env": "SECRET=1", "sub/ref.md": "ref" });
	const srcRoot = join(f.base, "root");
	const before = snapshot(srcRoot);
	const config = cfgWith({ p: [srcRoot] }, f.target);
	await sync(config, "p");
	await sync(config, "p", { force: true });
	assert.deepEqual(snapshot(srcRoot), before);
	rmSync(f.base, { recursive: true, force: true });
});

test("模式切换往返 + 清单落盘（SC-001/SC-002 离线等价）", async () => {
	const f = fixture();
	f.mk("std", "common", SKILL("c"));
	f.mk("std", "std-only", SKILL("s"));
	f.mk("wri", "common", SKILL("c"));
	f.mk("wri", "wri-only", SKILL("w"));
	const config = cfgWith(
		{ standard: [join(f.base, "std")], writing: [join(f.base, "wri")] },
		f.target,
	);
	await sync(config, "writing");
	let names = readdirSync(f.target).filter((n) => !n.startsWith("."));
	assert.deepEqual(names.sort(), ["common", "wri-only"]);
	assert.equal(readManifest(f.target).preset, "writing");
	await sync(config, "standard");
	names = readdirSync(f.target).filter((n) => !n.startsWith("."));
	assert.deepEqual(names.sort(), ["common", "std-only"]);
	assert.equal(readManifest(f.target).preset, "standard");
	rmSync(f.base, { recursive: true, force: true });
});

test("并发合并：同刻两次 sync 共享一个结果（FR-008, EC-005）", async () => {
	const f = fixture();
	f.mk("root", "alpha", SKILL("a"));
	const config = cfgWith({ p: [join(f.base, "root")] }, f.target);
	const [a, b] = await Promise.all([sync(config, "p"), sync(config, "p")]);
	assert.equal(a, b); // 同一 promise 结果
	assert.equal(a.error, null);
	rmSync(f.base, { recursive: true, force: true });
});