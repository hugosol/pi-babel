import { realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

interface Package {
	id: string;
	name: string;
	version: string;
	source: string | null;
	manifest_path: string;
}

interface Metadata {
	workspace_root: string;
	workspace_members: string[];
	packages: Package[];
	resolve: {
		root: string | null;
		nodes: {
			id: string;
			deps: { name: string; pkg: string; dep_kinds: { kind: string | null }[] }[];
		}[];
	} | null;
}

export interface Crate {
	id: string;
	name: string;
	version: string;
	source: string;
	manifest: string;
}

function cargo(...args: string[]) {
	const child = Bun.spawnSync(["cargo", ...args], {
		env: { ...process.env, RUSTUP_AUTO_INSTALL: "0", CARGO_NET_OFFLINE: "true" },
		stdout: "pipe", stderr: "pipe",
	});
	if (child.exitCode !== 0) throw new Error(`Cargo resolution unavailable: ${child.stderr.toString().trim()}`);
	return child.stdout.toString().trim();
}

export function workspaceRoot() {
	const manifest = cargo("locate-project", "--workspace", "--message-format", "plain");
	return realpathSync(dirname(manifest));
}

function crate(pkg: Package): Crate {
	const { name, version, manifest_path: manifest } = pkg;
	return { id: `${name}@${version}`, name, version, source: pkg.source ?? dirname(manifest), manifest };
}

export function selectCrates(selectors: string[], memberOnly: boolean, fromSource?: string) {
	const selected = new Map<string, Crate>();
	const missing = new Set(selectors);
	function include(pkg: Package, alias: string) {
		const target = crate(pkg);
		if (selectors.length) {
			let matched = false;
			for (const selector of selectors) {
				const [name, version, ...rest] = selector.split("@");
				if (rest.length || (version !== undefined && version !== target.version)) continue;
				if (name !== pkg.name && name.replace(/-/g, "_") !== alias) continue;
				missing.delete(selector);
				matched = true;
			}
			if (!matched) return;
		}
		const previous = selected.get(target.id);
		if (previous && previous.source !== target.source) throw new Error(`Multiple sources for ${target.id}`);
		selected.set(target.id, target);
	}

	let root: string;
	const args = ["metadata", "--format-version", "1", "--offline", "--locked"];
	if (fromSource !== undefined) {
		const manifest = realpathSync(statSync(fromSource).isDirectory() ? join(fromSource, "Cargo.toml") : fromSource);
		const local: Metadata = JSON.parse(cargo(...args, "--no-deps", "--manifest-path", manifest));
		const pkg = local.packages.find(p => resolve(p.manifest_path) === manifest);
		if (!pkg) throw new Error(`Select a local crate manifest, not a virtual workspace: ${manifest}`);
		include(pkg, pkg.name.replace(/-/g, "_"));
		root = workspaceRoot();
	} else {
		const data: Metadata = JSON.parse(cargo(...args, "--all-features"));
		if (!data.resolve) throw new Error("Missing Cargo dependency resolution");
		const members = new Set(memberOnly && data.resolve.root ? [data.resolve.root] : data.workspace_members);
		const packages = new Map(data.packages.map(pkg => [pkg.id, pkg]));
		for (const node of data.resolve.nodes) {
			if (!members.has(node.id)) continue;
			for (const edge of node.deps) {
				if (!edge.dep_kinds.some(d => d.kind === null || d.kind === "dev")) continue;
				const pkg = packages.get(edge.pkg);
				if (!pkg) throw new Error(`Unresolved dependency: ${edge.name}`);
				include(pkg, edge.name);
			}
		}
		root = realpathSync(data.workspace_root);
	}
	if (missing.size) throw new Error(`No resolved direct dependency: ${[...missing].join(", ")}`);
	if (memberOnly && selected.size > 1) throw new Error(`Ambiguous dependency: ${[...selected.keys()].join(", ")}`);
	return { root, crates: [...selected.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}
