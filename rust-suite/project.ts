import { parseArgs } from "node:util";
import { selectCrates, workspaceRoot } from "./project/cargo";
import { inventory, plan, publish, type Skill } from "./project/store";

export type ProjectTarget = Skill & { action?: string };

function run([command, ...args]: string[]) {
	if (command === "clean" || command === "list") {
		const { values, positionals } = parseArgs({
			args, allowPositionals: true,
			options: { all: { type: "boolean" }, confirm: { type: "boolean" } },
		});
		if (command === "list" && args.length) throw new Error("Usage: list");
		if (command === "clean" && Boolean(values.all) === Boolean(positionals.length)) {
			throw new Error("Usage: clean <crate@version ... | --all> [--confirm]");
		}
		const root = workspaceRoot();
		return { root, targets: inventory(root, positionals, !!values.confirm), removed: !!values.confirm };
	}
	if (command !== "plan" && command !== "lookup" && command !== "publish") {
		throw new Error("Usage: project.ts <plan|lookup|publish|list|clean>");
	}
	const { values, positionals } = parseArgs({
		args, allowPositionals: true,
		options: { force: { type: "boolean" }, "from-source": { type: "string" } },
	});
	if (command === "lookup" && (positionals.length !== 1 || values.force || values["from-source"] !== undefined)) {
		throw new Error("Usage: lookup <crate|alias|crate@version>");
	}
	const draft = command === "publish" ? positionals.pop() : undefined;
	if (command === "publish" && (!draft || positionals.length !== 1 || !positionals[0].includes("@"))) {
		throw new Error("Usage: publish <crate@version> <bundleDir> [--force] [--from-source PATH]");
	}
	const { root, crates } = selectCrates(positionals, command === "lookup", values["from-source"]);
	const targets = plan(root, crates, !!values.force);
	if (draft) {
		const [target] = targets;
		if (targets.length !== 1 || target.id !== positionals[0]) throw new Error(`Expected an exact crate ID: ${positionals[0]}`);
		if (target.action !== "skip") publish(root, target, draft);
	}
	return { root, targets };
}

if (import.meta.main) {
	try {
		process.stdout.write(`${JSON.stringify(run(process.argv.slice(2)))}\n`);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
		process.exitCode = 1;
	}
}
