import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ompAdapter, type OmpCommandContext, type OmpExtensionApi, type OmpRunInitiationHandler } from "../../adapters/omp";
import { defineExtension, defineImplementation } from "../../framework/interface";
import type { ActionDelivery } from "../../framework/interface/command";
import { withCapturedStderr } from "./support/captured-stderr";

function host(id: string) {
	const commands = new Map<string, Parameters<OmpExtensionApi["registerCommand"]>[1]>();
	const notices: Array<{ level: string; message: string }> = [];
	const messages: unknown[] = [];
	const session = { idle: true, pending: false };
	let beforeStart: OmpRunInitiationHandler | undefined;
	const ctx: OmpCommandContext = {
		agent: { kind: "main", id: "Main" },
		sessionManager: { getSessionId: () => id, getBranch: () => [] },
		isIdle: () => session.idle,
		hasPendingMessages: () => session.pending,
		hasUI: true,
		ui: { notify(message, level = "info") { notices.push({ level, message }); }, setWidget() {} },
	};
	const api: OmpExtensionApi = {
		registerTool() {}, setLabel() {}, appendEntry() {},
		on(event: string, handler: never) { if (event === "before_agent_start") beforeStart = handler; },
		registerCommand(name, registration) { commands.set(name, registration); },
		async sendUserMessage(text, options) { messages.push({ text, options }); },
		sendMessage(message, options) { messages.push({ message, options }); },
	};
	return {
		api, commands, notices, messages, session,
		run: (name: string, args = "") => commands.get(name)!.handler(args, ctx),
		prompt: async () => (await beforeStart!({ type: "before_agent_start", prompt: "review" }, ctx))?.message?.content,
	};
}

const definition = defineExtension({
	id: "manual-probe", displayName: "Manual probe",
	commands: [
		{ type: "toggle", name: "automatic", state: "enabled" },
		{ type: "free", name: "cache", description: "Inspect cached sources" },
		{ type: "free", name: "audit" },
		{ type: "free", name: "sync" },
		{ type: "free", name: "docs" },
	],
	prompts: [{ tag: "auto", strategy: "every-enabled-run", content: "Automatic guidance" }],
});

function bind(id = "current") {
	const target = host(id);
	const reads: string[] = [];
	const audits: string[] = [];
	const implementation = defineImplementation({
		create: () => ({ reads, audits }),
		commands: {
			cache(state, { args, feedback }: ActionDelivery) {
				state.reads.push(args);
				feedback.notify("info", "2 cached sources");
			},
			audit(state, { args, feedback }: ActionDelivery) {
				if (args !== "" && args !== "safety") {
					feedback.notify("error", "Usage: /audit [safety]");
					return;
				}
				const mode = args || "full";
				state.audits.push(mode);
				return { workflow: `Review mode: ${mode}` };
			},
			sync(_state, { args }: ActionDelivery) {
				const [option, ...names] = args.split(" ");
				return { workflow: `Sync ${names.join(", ")} with ${option}` };
			},
			async docs(_state, { args }: ActionDelivery) {
				if (!args) throw new Error("Missing documentation target");
				return { workflow: `Look up API references\n${args}` };
			},
		},
	});
	expect(ompAdapter(definition, { implementation })(target.api).bound).toBe(true);
	return { ...target, reads, audits };
}

const user = (text: string) => ({ text, options: { attribution: "user" } });

test("P1/P2/P5/P6: the advertised local command treats shell syntax as data, idle or busy", async () => {
	const h = bind();
	expect(h.commands.get("cache")?.description).toBe("Inspect cached sources");
	const dir = mkdtempSync(join(tmpdir(), "free-command-"));
	try {
		const marker = join(dir, "unexpected.txt");
		const args = `  "C:\\My Src\\中文\\Foo.RS"  & echo unexpected > "${marker}"  `;
		await h.run("cache", args);
		h.session.idle = false;
		await h.run("cache", "Tokio");
		expect(h.reads).toEqual([args, "Tokio"]);
		expect(existsSync(marker)).toBe(false);
		expect(h.notices).toEqual(Array(2).fill({ level: "info", message: "2 cached sources" }));
		expect(h.messages).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P3: the extension chooses the default, explicit mode and multi-name option semantics", async () => {
	const h = bind();
	await h.run("audit");
	await h.run("audit", "safety");
	await h.run("sync", "--refresh Tokio serde");
	expect(h.audits).toEqual(["full", "safety"]);
	expect(h.messages).toEqual([user("Review mode: full"), user("Review mode: safety"), user("Sync Tokio, serde with --refresh")]);
});

test("P4: an invalid mode gives only the extension's usage and starts no audit", async () => {
	const h = bind();
	await h.run("audit", "safety extra");
	expect(h.notices).toEqual([{ level: "error", message: "Usage: /audit [safety]" }]);
	expect(h.audits).toEqual([]);
	expect(h.messages).toEqual([]);
});

test("P7: only the invoking session receives one user request with the instruction and original arguments", async () => {
	const current = bind();
	const other = bind("other");
	await current.run("docs", "Tokio  spawn");
	expect(current.messages).toEqual([user("Look up API references\nTokio  spawn")]);
	expect(other.messages).toEqual([]);
});

test.each([{ idle: false, pending: false }, { idle: true, pending: true }])(
	"P8: an active run or pending messages refuse a workflow without queuing it (%j)", async status => {
		const h = bind();
		Object.assign(h.session, status);
		await h.run("docs", "blocked");
		expect(h.notices).toEqual([{ level: "error", message: expect.stringMatching(/idle/i) }]);
		expect(h.messages).toEqual([]);
		h.session.idle = true;
		h.session.pending = false;
		await h.run("docs", "fresh");
		expect(h.messages).toEqual([user("Look up API references\nfresh")]);
	},
);

test("P8: an async command cannot wait out a busy session or submit after a run starts", async () => {
	const h = bind();
	h.session.idle = false;
	const busy = h.run("docs", "already busy");
	h.session.idle = true;
	await busy;
	const idle = h.run("docs", "became busy");
	h.session.idle = false;
	await idle;
	expect(h.messages).toEqual([]);
	expect(h.notices.map(notice => notice.level)).toEqual(["error", "error"]);
});

test("an asynchronous extension failure reports one error and submits nothing", async () => {
	const h = bind();
	await h.run("docs");
	expect(h.notices).toEqual([{ level: "error", message: expect.stringContaining("Missing documentation target") }]);
	expect(h.messages).toEqual([]);
});

test("P10/P11: the toggle still flips with extra text and manual commands leave automatic prompts off", async () => {
	const h = bind();
	await h.run("automatic", "off extra");
	expect(await h.prompt()).toBe("Automatic guidance");
	await h.run("automatic");
	expect(await h.prompt()).toBeUndefined();
	await h.run("cache", "local");
	await h.run("docs", "manual");
	expect(h.reads).toEqual(["local"]);
	expect(h.messages).toEqual([user("Look up API references\nmanual")]);
	expect(await h.prompt()).toBeUndefined();
});

test("P11: extra words on directed and fixed actions never fall through to a free command", async () => {
	const h = host("mixed");
	const mixed = defineExtension({
		id: "mixed-controls", displayName: "Mixed controls",
		commands: [
			{ type: "directed", name: "route", state: "enabled" },
			{ type: "actions", name: "fixed", actions: { inspect: "Inspect" } },
			{ type: "free", name: "manual" },
		],
	});
	const effects: string[] = [];
	const implementation = defineImplementation({
		create: () => effects,
		commands: {
			route: { run(state, directive, _delivery) { state.push(directive.kind); } },
			fixed: { inspect(state) { state.push("inspect"); } },
			manual: () => ({ workflow: "Manual request" }),
		},
	});
	expect(ompAdapter(mixed, { implementation })(h.api).bound).toBe(true);
	await h.run("route", "off extra");
	await h.run("fixed", "inspect extra");
	expect(effects).toEqual([]);
	expect(h.messages).toEqual([]);
	await h.run("manual");
	expect(h.messages).toEqual([user("Manual request")]);
});

test("a missing free implementation refuses binding before advertising the command", () => {
	const h = host("missing");
	const missing = defineExtension({ id: "missing-free", displayName: "Missing", commands: [{ type: "free", name: "lookup" }] });
	const implementation = defineImplementation({ create: () => ({}) });
	const { value, stderr } = withCapturedStderr(() => ompAdapter(missing, { implementation })(h.api));
	expect(value.bound).toBe(false);
	expect(h.commands.has("lookup")).toBe(false);
	expect(stderr).toContain("lookup");
});
