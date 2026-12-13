#!/usr/bin/env node
// dsh-agy-skill-sync — 在线验收脚本（T010，SC-001..SC-005）
// 前提：插件已挂载且 DSH 已重启。用法：
//   node tools/acceptance.mjs [--base http://127.0.0.1:<port>]
// 不传 --base 时从 ~/.dsh/agy-accounts/.link-endpoint.json 读端口。
// 只经 HTTP run 接口驱动同步；断言主根+隔离槽集合、手工目录保留、幂等、源只读。
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const argBase = process.argv.includes("--base")
	? process.argv[process.argv.indexOf("--base") + 1]
	: null;
const ep = JSON.parse(readFileSync(join(homedir(), ".dsh/agy-accounts/.link-endpoint.json"), "utf8"));
const base = (argBase ?? ep.url).replace(/\/plugins\/agy-link\/?$/, "").replace(/\/$/, "");
const API = `${base}/plugins/dsh-agy-skill-sync`;

let failures = 0;
function check(name, cond, detail = "") {
	console.log(`${cond ? "✔" : "✘"} ${name}${detail ? " — " + detail : ""}`);
	if (!cond) failures++;
}

async function run(preset, force = false) {
	const res = await fetch(`${API}/run`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ preset, force }),
	});
	const doc = await res.json();
	if (!doc.ok) throw new Error(`run ${preset} failed: ${JSON.stringify(doc)}`);
	return doc.report;
}

function skillNames(dir) {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith("."))
		.filter((e) => existsSync(join(dir, e.name, "SKILL.md")))
		.map((e) => e.name).sort();
}

function snapshotRoots(roots) {
	const out = new Map();
	const walk = (d, rel) => {
		if (!existsSync(d)) return;
		for (const ent of readdirSync(d, { withFileTypes: true })) {
			const r = rel === "" ? ent.name : `${rel}/${ent.name}`;
			const p = join(d, ent.name);
			if (ent.isDirectory()) walk(p, r);
			else if (ent.isFile()) {
				const st = statSync(p);
				out.set(`${d}::${r}`, `${st.size}:${Math.round(st.mtimeMs)}`);
			}
		}
	};
	for (const r of roots) walk(r, "");
	return out;
}

const state0 = await (await fetch(`${API}/state`)).json();
check("state 接口可达", state0.ok === true);
const cfg = state0.config;
const target = cfg.targetRoot;

// 手工哨兵：清单外目录，全程必须保留（US-004/SC-002）
const sentinel = join(target, "acceptance-sentinel");
const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
mkdirSync(sentinel, { recursive: true });
writeFileSync(join(sentinel, "SKILL.md"), "---\nname: acceptance-sentinel\ndescription: acceptance probe\n---\nkeep me\n");

// 源只读快照（SC-005）
const allRoots = [...new Set(Object.values(cfg.presetRoots).flat())];
const srcBefore = snapshotRoots(allRoots);

// SC-001：writing 集
const rW = await run("writing");
const expectW = skillNames(cfg.presetRoots.writing[0]).filter((n) => !rW.skipped.some((s) => s.name === n));
const gotW = skillNames(target).filter((n) => n !== "acceptance-sentinel");
check("SC-001 writing 主根集合", JSON.stringify(gotW) === JSON.stringify(expectW.sort()), `got=${gotW.length} expect=${expectW.length}`);
check("SC-001 writing 无 standard 专属", !gotW.includes("git-commit-emoji") || cfg.presetRoots.writing.some((r) => existsSync(join(r, "git-commit-emoji"))));

// 池镜像断言（SC-001 隔离槽）：等镜像落地
await new Promise((r) => setTimeout(r, 4000));
const poolRes = await fetch(`${ep.url}/status`).then((r) => r.json()).catch(() => null);
const isolated = (poolRes?.pool?.accounts ?? []).filter((a) => a.dir && !a.systemHome);
for (const acc of isolated) {
	const dir = join(acc.dir, ".gemini/config/skills");
	const got = skillNames(dir).filter((n) => n !== "acceptance-sentinel");
	check(`SC-001 隔离槽 ${acc.alias ?? acc.id} 集合`, JSON.stringify(got) === JSON.stringify(expectW.sort()), `got=${got.length}`);
}

// SC-003：幂等（同模式再跑一次 noop）
const rW2 = await run("writing");
check("SC-003 幂等 noop", rW2.noop === true);

// SC-002：切 standard，writing 专属退场，哨兵保留
const rS = await run("standard");
const expectS = skillNames(cfg.presetRoots.standard[0]).filter((n) => !rS.skipped.some((s) => s.name === n));
const gotS = skillNames(target).filter((n) => n !== "acceptance-sentinel");
check("SC-002 standard 主根集合", JSON.stringify(gotS) === JSON.stringify(expectS.sort()), `got=${gotS.length} expect=${expectS.length}`);
check("SC-002 哨兵保留", existsSync(join(sentinel, "SKILL.md")));
const wriOnly = expectW.filter((n) => !expectS.includes(n));
check("SC-002 writing 专属已清理", wriOnly.every((n) => !gotS.includes(n)), `wriOnly=${wriOnly.join(",") || "(无)"}`);

// SC-004：video 超限跳过可见
const rV = await run("video");
check("SC-004 video 跳过项可见", Array.isArray(rV.skipped), `skipped=${rV.skipped.length}`);
const bigSkips = rV.skipped.filter((s) => /maxSkillBytes/.test(s.reason));
console.log(`  video 超限跳过: ${bigSkips.map((s) => s.name).join(", ") || "(无)"}`);

// SC-005：源只读
const srcAfter = snapshotRoots(allRoots);
let srcChanged = [];
for (const [k, v] of srcBefore) if (srcAfter.get(k) !== v) srcChanged.push(k);
check("SC-005 源技能根零变化", srcChanged.length === 0, srcChanged.slice(0, 3).join("; "));

// 收尾：恢复 standard 面 + 删哨兵
await run("standard");
rmSync(sentinel, { recursive: true, force: true });

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);