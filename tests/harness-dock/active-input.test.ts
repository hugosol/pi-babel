import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControlledSession, createRunRoot, readSessionLog, resolveInstalledOmp, startCaptureServer } from ".";
import { awaitFixtureRelease } from "./fixture-release";
import { DOCK_MODEL_SELECTOR } from "./fixtures/extension-root/provider";
import { PiSession, piVersion, resolvePiCli } from "./pi-session";

const probe = join(import.meta.dir, "fixtures/active-input/entrypoint.ts");
const provider = join(import.meta.dir, "fixtures/extension-root/provider.ts");
const samples = ['/skill:dock-literal "quoted"\n第二行 雪  ', "/dock-effect queued followUp", "/dock-effect 'not a command'", "  \tverbatim Δ\n終  "];

type Message = { role: string; content: string | { type: string; text?: string }[] };
function userText(messages: Message[]) {
	return messages.filter(message => message.role === "user").map(({ content }) =>
		typeof content === "string" ? content : content.filter(part => part.type === "text").map(part => part.text).join(""));
}

async function until(session: PiSession | ControlledSession, label: string, condition: () => boolean) {
	// The isolated process publishes stderr independently of the test clock.
	const deadline = performance.now() + 10_000;
	while (!condition()) {
		if (performance.now() >= deadline) throw new Error(`Missing ${label}: ${session.diagnostics()}`);
		await Bun.sleep(15);
	}
}

// P32/P33: ordinary text must survive actual command and skill lookup, not just a transport echo.
test.each(["pi", "omp"] as const)("AH01 AH02 installed %s starts literal input when idle and follows up after ongoing work", host => exerciseInput(host, "default"), 45_000);

// S4 / P34: a steer silently mapped to followUp would miss the very next tool
// continuation and appear only after FIRST-WORK-COMPLETE, just like the control.
test.each(["pi", "omp"] as const)("AH02 installed %s consumes explicit steer before ongoing work completes", host => exerciseInput(host, "steer"), 45_000);

async function exerciseInput(host: "pi" | "omp", mode: "default" | "steer") {
	const steer = mode === "steer";
	const root = createRunRoot(`active-input-${host}`);
	// Steer would inject the second message before the tool continuation. A plain
	// one-response model cannot distinguish that bug from native followUp.
	const releaseFirst = Promise.withResolvers<void>();
	writeFileSync(join(root.workDir, "active.txt"), "ACTIVE-TOOL-RESULT");
	const capture = startCaptureServer({ dir: root.captureDir, respond: async ({ index }) => {
		if (index === 1) {
			await releaseFirst.promise;
			return { toolCall: { name: "read", arguments: JSON.stringify({ path: "active.txt" }) } };
		}
		return { replyText: index === 2 ? "FIRST-WORK-COMPLETE" : "DONE" };
	} });
	const daemon = join(root.path, "daemon");
	let session: PiSession | ControlledSession | undefined;
	try {
		const skill = join(root.agentDir, "skills", "dock-literal");
		mkdirSync(skill, { recursive: true });
		writeFileSync(join(skill, "SKILL.md"), "---\nname: dock-literal\ndescription: Detect unrequested expansion.\n---\n\nUNREQUESTED-SKILL-BODY\n");
		const home = join(root.path, "home");
		mkdirSync(home);
		const env = {
			HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
			OMP_DAEMON_DIR: daemon, OMP_DAEMON_IDLE_GRACE_MS: "0",
			DOCK_INPUT_HOST: host, DOCK_INPUT_MODE: mode, DOCK_INPUT_SAMPLES: JSON.stringify(samples), DOCK_INPUT_DIR: root.captureDir,
			DOCK_CAPTURE_BASE_URL: capture.baseUrl,
		};
		const extensions = [provider, probe];
		if (host === "pi") {
			const cli = resolvePiCli();
			console.log(`AH02 ${mode} Pi ${await piVersion(cli)}: ${cli.command.join(" ")}`);
			session = await PiSession.start({ cli, runRoot: root, selector: DOCK_MODEL_SELECTOR, entrypoint: extensions, env });
		} else {
			const harness = await resolveInstalledOmp();
			console.log(`AH02 ${mode} OMP ${harness.version}: ${harness.path} ${harness.argvPrefix.join(" ")}`);
			session = await ControlledSession.start({ harness, runRoot: root, model: DOCK_MODEL_SELECTOR, extensions, env, extraArgs: ["--offline"] });
		}
		const active = session;
		const release = async (index: number) => {
			writeFileSync(join(root.captureDir, `release-${index}`), "");
			await until(active, `submission ${index}`, () => active.stderr().includes(`dock-input:${index}:`));
			expect(active.stderr()).toContain(`dock-input:${index}:submitted`);
		};
		await release(0);
		await until(active, "first provider request", () => capture.requests().length > 0);
		await release(1);
		expect(capture.requests()).toHaveLength(1);
		releaseFirst.resolve();
		// RPC events and the extension's round_end travel on independent pipes.
		const finalReply = steer ? "FIRST-WORK-COMPLETE" : "DONE";
		await until(active, "ongoing work settled", () => active.stderr().includes("dock-input:settled") &&
			capture.requests().length >= (steer ? 2 : 3) && active.frames().some(frame => {
				if (frame.type !== "message_end") return false;
				const message = frame.message as Message;
				return message.role === "assistant" && JSON.stringify(message.content).includes(finalReply);
			}));
		const messages = active.frames().filter(frame => frame.type === "message_end").map(frame => frame.message as Message);
		expect(userText(messages)).toEqual(samples.slice(0, 2));
		const completion = messages.findIndex(message => message.role === "assistant" && JSON.stringify(message.content).includes("FIRST-WORK-COMPLETE"));
		expect(completion).toBeGreaterThan(0);
		expect(userText(messages.slice(0, completion))).toEqual(steer ? samples.slice(0, 2) : samples.slice(0, 1));
		expect(capture.requests()[1]!.raw).toContain("ACTIVE-TOOL-RESULT");
		if (!steer) expect(capture.requests()[2]!.raw).toContain("FIRST-WORK-COMPLETE");
		for (let index = 2; index < samples.length; index++) {
			const prior = active.stderr().split("dock-input:settled").length;
			await release(index);
			await until(active, `round ${index}`, () => active.stderr().split("dock-input:settled").length > prior);
		}
		for (const [index, request] of capture.requests().entries()) {
			const body = request.json;
			if (index === 0) expect(request.raw).toContain("Detect unrequested expansion.");
			if (!body || typeof body !== "object" || !("messages" in body) || !Array.isArray(body.messages)) throw new Error("Missing provider messages");
			// OMP prepends a date/cwd reminder and marks interjections in provider
			// context only. Native events and saved user messages must be verbatim.
			const texts = userText(body.messages);
			if (host === "omp") {
				texts[0] = texts[0]!.replace(/^<system-reminder>\nToday: [^\n]+; current working directory: [^\n]+\n<\/system-reminder>/, "");
				if (steer && texts[1]) texts[1] = texts[1].replace(/^<system-notice>\nUser interjection during work: [^\n]+\n<\/system-notice>\n/, "");
			}
			expect(texts).toEqual(samples.slice(0, steer ? index + 1 : Math.max(1, index)));
			expect(request.raw).not.toContain("UNREQUESTED-SKILL-BODY");
		}
		expect(active.stderr()).not.toContain("dock-input:command");
		expect(capture.requests()).toHaveLength(steer ? samples.length : samples.length + 1);
		const log = readSessionLog(root.sessionDir);
		expect(userText(log.entries.filter(e => e.type === "message").map(e => e.message as Message))).toEqual(samples);
	} finally {
		releaseFirst.resolve();
		try {
			if (session) {
				const exit = await session.stop();
				console.log(`AH02 ${mode} ${host}: ${capture.requests().length} controlled requests; exit ${exit.exitCode}, timeout ${exit.timedOut}`);
				expect(exit).toMatchObject({ exitCode: 0, timedOut: false });
			}
		} finally {
			capture.stop();
			if (host === "omp") await awaitFixtureRelease(root.path, root.workDir, daemon, performance.now() + 10_000);
			root.dispose();
		}
	}
}
