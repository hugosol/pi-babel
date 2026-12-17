import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const directory = join(homedir(), ".omp", "rust-suite", "cache");
const days = { std: 30, "docs.rs": 7, "releases.rs": 365, "lib.rs": 1, clippy: 14 };
const crateName = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const release = /^\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;

type Key = { source: keyof typeof days; crate: string; version: string; url: string };
type Page = { status: number; pageVersion: string; body: string };
type Entry = Key & Page & { fetchedAt: number };

function isKey(value: Record<string, unknown>): value is Key {
	const { source, crate, version, url } = value;
	return typeof source === "string" && Object.prototype.hasOwnProperty.call(days, source)
		&& typeof crate === "string" && (crateName.test(crate) || (crate === "-" && source !== "docs.rs" && source !== "lib.rs"))
		&& typeof version === "string" && (release.test(version) || version === "latest" || version === "stable")
		&& typeof url === "string" && /^https?:\/\//.test(url) && URL.canParse(url);
}

function filename({ source, crate, version, url }: Key) {
	const digest = createHash("sha256").update(JSON.stringify([source, crate, version, url])).digest("hex");
	return `doc-${digest}.json`;
}

function pageProblem({ version }: Key, { status, pageVersion, body }: Page) {
	if (status !== 200) return `expected HTTP 200, received ${status}`;
	if (typeof pageVersion !== "string" || !release.test(pageVersion) || (release.test(version) && version !== pageVersion)) {
		return `expected version ${version}, observed ${pageVersion}`;
	}
	// Inspect the page heading, not references to HTTP errors inside valid documentation.
	const text = typeof body === "string" && body.replace(/^(?:[\s#*_]|<[^>]*>|&nbsp;)*/i, "");
	if (!text) return "empty document";
	if (/^(?:(?:http|error)\s*)?[45]\d\d\b/i.test(text)
		|| /^(?:(?:page )?not found|the requested (?:resource|page) (?:does not exist|was not found))\b/i.test(text)
		|| /^(?:too many requests|(?:you (?:are being|have been) )?rate[- ]?limit(?:ed)?)\b/i.test(text)
		|| /^(?:access denied|forbidden|bad gateway|service unavailable|internal server error|failed to fetch|fetch failed)\b/i.test(text)) {
		return "error page or rate limit";
	}
}

function expiresAt(entry: Entry) {
	return entry.fetchedAt + days[entry.source] * 86_400_000;
}

async function load(name: string) {
	let raw: string;
	try {
		raw = await readFile(join(directory, name), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	let entry: Entry;
	try {
		entry = JSON.parse(raw);
	} catch (error) {
		if (error instanceof SyntaxError) return;
		throw error;
	}
	if (!entry || !isKey(entry) || filename(entry) !== name || !Number.isSafeInteger(entry.fetchedAt)
		|| entry.fetchedAt > Date.now() || pageProblem(entry, entry)) return;
	return { entry, bytes: Buffer.byteLength(raw) };
}

export async function cacheCommand(command: "cache-status" | "cache-clean", args: string): Promise<string> {
	const scope = args.trim();
	const clean = command === "cache-clean";
	if (clean && scope && scope !== "--expired" && scope !== "--all" && !crateName.test(scope)) {
		return "Usage: /cache-clean [--expired | --all | crate]";
	}
	if (!clean && scope && scope !== "--verbose") return "Usage: /cache-status [--verbose]";

	const files = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return [];
	});
	const stats = new Map<string, { count: number; expired: number; bytes: number }>();
	const details: string[] = [];
	let removed = 0, invalid = 0, count = 0, bytes = 0;
	const now = Date.now();
	for (const file of files) {
		if (!file.isFile() || !/^doc-[a-f0-9]{64}\.json$/.test(file.name)) continue;
		const record = scope === "--all" ? undefined : await load(file.name);
		if (clean) {
			if (scope !== "--all") {
				if (!record) continue;
				const matches = !scope || scope === "--expired" ? expiresAt(record.entry) <= now : record.entry.crate === scope;
				if (!matches) continue;
			}
			await rm(join(directory, file.name), { force: true });
			removed++;
			continue;
		}
		if (!record) {
			invalid++;
			continue;
		}
		const { entry } = record;
		const expiry = expiresAt(entry);
		const expired = expiry <= now;
		const group = stats.get(entry.source) ?? { count: 0, expired: 0, bytes: 0 };
		group.count++;
		if (expired) group.expired++;
		group.bytes += record.bytes;
		stats.set(entry.source, group);
		count++;
		bytes += record.bytes;
		if (scope === "--verbose") {
			details.push(`[${expired ? "expired" : "valid"}] ${entry.source} ${entry.crate}@${entry.pageVersion} ${entry.url} (expires: ${new Date(expiry).toISOString()})`);
		}
	}
	if (clean) return `Removed ${removed} cached documents (${scope || "--expired"}).`;
	return [
		`Rust docs cache: ${directory}`,
		...Array.from(stats, ([source, s]) => `${source}: ${s.count} items, ${s.bytes} bytes (expired: ${s.expired})`),
		`Total: ${count} items, ${bytes} bytes (invalid: ${invalid})`,
		...details.sort(),
	].join("\n");
}

async function cli([action, source, crate, version, url, ...options]: string[]) {
	const key = { source, crate, version, url };
	if (!isKey(key)) throw new Error(`Invalid source, crate, version or URL: ${source} ${crate} ${version} ${url}`);
	const name = filename(key);
	const path = join(directory, name);
	if ((action === "invalidate" && !options.length) || (action === "read" && options.length === 1 && options[0] === "--force")) {
		await rm(path, { force: true });
		return { hit: false, reason: "invalidated", ...key };
	}
	if (action === "read" && !options.length) {
		const record = await load(name);
		if (!record) return { hit: false, reason: "missing or invalid", ...key };
		if (expiresAt(record.entry) <= Date.now()) return { hit: false, reason: "expired", ...key };
		return { hit: true, ...record.entry };
	}
	if (action !== "write") throw new Error("Usage: cache.ts read|write|invalidate SOURCE CRATE VERSION URL [--force | HTTP_STATUS PAGE_VERSION]");
	const [status, pageVersion] = options;
	const body = status === "200" && options.length === 2 ? await Bun.stdin.text() : "";
	const page = { status: Number(status), pageVersion, body };
	const problem = options.length === 2 ? pageProblem(key, page) : "missing HTTP status or page version";
	if (problem) {
		await rm(path, { force: true });
		throw new Error(`Fetch failed for ${source} ${crate}@${version} ${url}: ${problem}`);
	}
	const entry: Entry = { ...key, ...page, fetchedAt: Date.now() };
	await mkdir(directory, { recursive: true });
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, JSON.stringify(entry), { flag: "wx" });
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
	return { stored: true, ...key, pageVersion: page.pageVersion, expiresAt: expiresAt(entry) };
}

if (import.meta.main) {
	try {
		console.log(JSON.stringify(await cli(process.argv.slice(2))));
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
