// dsh-agy-skill-sync — agy-link 耦合层（FR-006，EC-004）
// 唯一耦合 = 发现文件 + HTTP 端点；缺失/失败一律降级，不抛进对话步。
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

function endpointFile() {
	const stateBase = process.env.DSH_STATE_DIR
		? join(process.env.DSH_STATE_DIR, "agy-accounts")
		: join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "agy-accounts");
	return join(stateBase, ".link-endpoint.json");
}

export function readAgyEndpoint() {
	const file = endpointFile();
	if (!existsSync(file)) return null;
	try {
		const doc = JSON.parse(readFileSync(file, "utf8"));
		if (typeof doc?.url === "string" && doc.url.startsWith("http")) return doc;
	} catch {}
	return null;
}

/** fire-and-forget 池镜像；返回 {triggered, reason?}，永不 throw。 */
export function mirrorPool(log = () => {}) {
	const ep = readAgyEndpoint();
	if (!ep) return { triggered: false, reason: "agy-link endpoint file missing (plugin not installed/running?)" };
	const url = `${ep.url.replace(/\/$/, "")}/ecosystem/sync`;
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 15_000);
	fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ force: true }),
		signal: ctrl.signal,
	})
		.then(async (res) => {
			const doc = await res.json().catch(() => ({}));
			if (!res.ok || doc?.ok === false) log(`pool mirror non-ok: ${res.status} ${JSON.stringify(doc).slice(0, 200)}`);
		})
		.catch((e) => log(`pool mirror failed (degraded, primary root already synced): ${String(e?.message ?? e)}`))
		.finally(() => clearTimeout(timer));
	return { triggered: true };
}

/** 探活 + 拿隔离账号目录列表（验收脚本用）；失败返回 null。 */
export async function agyPoolAccounts() {
	const ep = readAgyEndpoint();
	if (!ep) return null;
	try {
		const res = await fetch(`${ep.url.replace(/\/$/, "")}/status`, { signal: AbortSignal.timeout(8000) });
		if (!res.ok) return null;
		const doc = await res.json();
		return (doc?.pool?.accounts ?? []).filter((a) => a.dir && !a.systemHome);
	} catch {
		return null;
	}
}