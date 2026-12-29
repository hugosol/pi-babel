import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as bg, until, sessionOf } from "@earendil-works/pi-roam/v1";
import {
	callAnswer,
	openPage,
	DESKTOP,
	testServer,
	owner,
	testModelProvider,
	TEST_MODEL_PROVIDER,
} from "@earendil-works/pi-roam/v1/testing";
import { makeWorkspace, Things, SessionAccess, callerKey } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Control, Prompt } from "../contract.ts";
import { routing } from "../routing.generated.ts";

const folder = mkdtempSync(join(tmpdir(), "roam-codebase-"));
for (const file of readdirSync(".")) if (/\.(tsx?|css|json)$/.test(file)) cpSync(file, join(folder, file));
const options = { plugins: [TEST_MODEL_PROVIDER, folder], leaveOut: ["ssh"], idleMs: 10000 };
const page = process.argv.includes("--ui")
	? await openPage({ ...options, as: owner, viewport: DESKTOP, ownServer: "Codebase" }, bg)
	: null;
let server = page?.server ?? (await testServer(options, bg));

async function waitFor(check) {
	for (let i = 0; i < 150; i++) {
		if (await check()) return;
		await delay(80);
	}
	throw Error("Timed out: " + check);
}

try {
	const by = await owner(server, bg);
	const root = (f) => server.host.root(f, bg);
	const workspace = await root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx));
	const provider = await testModelProvider(
		server,
		{ workspace, by, script: ["ACK", callAnswer("codemode", { code: "return 1" }), "ACK"] },
		bg,
	);
	const session = await root(async (ctx) =>
		sessionOf(
			(
				await makeWorkspace(
					await ctx.get(Things, {}),
					SessionWorkspace,
					{
						workspace,
						name: "Codebase test",
						input: { location: null, model: { provider, model: "faux-1", thinking: "off" } },
						by: { kind: "person", person: by.person },
					},
					ctx,
				)
			).workspace,
		),
	);
	const { agentThing: thing } = await root(async (ctx) =>
		until((await ctx.get(SessionAccess, { session, callerKey: callerKey(by) })).answer, Boolean, ctx),
	);
	const exercise = async (fn) =>
		(await server.client(by, bg)).root(async (ctx) => {
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing });
			const conversation = await until(agent.main, Boolean, ctx);
			const toggle = await ctx.get(Control, { session, conversation });
			const c = await ctx.get(AgentConversation, { session, conversation });
			const entries = async () => (await c.entries({ limit: 100, order: "ascending" }, ctx)).items;
			const set = async (enabled) => {
				await toggle.setEnabled({ enabled }, ctx);
				await until(toggle.enabled, (v) => v === enabled, ctx);
			};
			const send = async (text, expected) => {
				const n = (await entries()).length;
				await c.submit({ parts: [text], whenBusy: "followUp", requestId: crypto.randomUUID() }, ctx);
				await waitFor(async () => {
					const last = (await entries()).slice(n).at(-1);
					return last?.kind === "pi.assistant" && last.model[0].stopReason === "stop";
				});
				const rows = (await entries()).slice(n);
				if (text === "enabled") assert.equal(rows.filter((r) => r.kind === "pi.assistant").length, 2);
				const prompts = rows.filter((r) => r.kind === Prompt.kind);
				assert.deepEqual(
					prompts.map((p) => p.data.identity),
					expected ? [expected.identity] : [],
				);
				if (expected) assert.equal(prompts[0].model[0].content, expected.content);
				assert.equal(rows.filter((r) => r.kind === "pi.harness.input").length, 1);
				console.log(text, expected?.identity ?? "off");
			};
			await fn({ send, set, toggle, ctx });
		}, bg);
	await exercise(async ({ send, set, toggle, ctx }) => {
		assert.equal(await until(toggle.enabled, () => true, ctx), false);
		await send("initial", null);
		if (page) {
			const b = page.browser;
			const button = '[aria-label="Codebase Tools 提示词"]';
			const pressed = (value) =>
				waitFor(() => b.evaluate(`!!document.querySelector('${button}[aria-pressed="${value}"]:not(:disabled)')`));
			await page.open(`/w/${workspace}/${session}`);
			await pressed(false);
			await b.type("[data-message]", "unsent draft");
			await b.click(button);
			await pressed(true);
			assert.equal(toggle.enabled.value, true);
			await send("enabled", routing.first);
			await waitFor(() => b.evaluate(`!!document.querySelector('[data-transcript-entry="${Prompt.kind}"]')`));
			assert.equal(await b.evaluate("document.body.innerText.includes('codebase-memory-mcp')"), false);
			assert.equal(await b.evaluate("document.querySelector('[data-message]').innerText.trim()"), "unsent draft");
			await b.click(button);
			await pressed(false);
			await send("disabled", null);
			await set(true);
			await pressed(true);
			assert.deepEqual(b.errors, []);
		} else {
			await set(true);
			await set(true);
			await send("enabled", routing.first);
			await send("again", routing.next);
			await set(false);
			await send("disabled", null);
			await set(true);
			await send("reenabled", routing.next);
		}
	});
	assert.deepEqual(server.errors, []);
	if (!page) {
		server = await server.restart(bg);
		await exercise(async ({ send, toggle, ctx }) => {
			assert.equal(await until(toggle.enabled, () => true, ctx), true);
			await send("restarted", routing.next);
		});
	}
	assert.deepEqual(server.errors, []);
	console.log("PASS");
} finally {
	if (server.errors.length) console.dir(server.errors, { depth: 3 });
	if (page) await page.close(bg);
	else await server.close(bg);
	rmSync(folder, { recursive: true, force: true });
}
