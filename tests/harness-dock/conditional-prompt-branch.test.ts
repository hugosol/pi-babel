import { expect, test } from "bun:test";
import { join } from "node:path";
import { providerMessages } from "../workflow-agent/support/prompt-dock";
import { DEFAULT_CAPTURE_REPLY_TEXT, startCaptureServer } from "./capture-server";
import { first } from "./fixtures/conditional-prompt-branch/first";
import { repeat } from "./fixtures/conditional-prompt-branch/repeat";
import { DOCK_CAPTURE_BASE_URL_ENV, DOCK_MODEL_SELECTOR } from "./fixtures/extension-root/provider";
import { resolveInstalledOmp } from "./installed-omp";
import { createRunRoot } from "./run-root";
import { ControlledSession } from "./session";
import { customMessages } from "./session-log";

const fixtures = join(import.meta.dir, "fixtures");
const sensitive = "DOCK-INPUT-SECRET";
const match = "first and repeat";

test("OMP selects conditional prompts on the active branch and isolates a failed condition", async () => {
	const harness = await resolveInstalledOmp();
	const runRoot = createRunRoot("conditional-prompt-branch");
	const capture = startCaptureServer({ dir: runRoot.captureDir });
	try {
		const session = await ControlledSession.start({
			harness, runRoot,
			extensions: [
				join(fixtures, "extension-root/provider.ts"),
				join(fixtures, "conditional-prompt-branch/first.ts"),
				join(fixtures, "conditional-prompt-branch/repeat.ts"),
			],
			model: DOCK_MODEL_SELECTOR,
			env: { [DOCK_CAPTURE_BASE_URL_ENV]: capture.baseUrl },
			extraArgs: ["--offline"],
		});
		async function toggleBoth() {
			for (const command of ["/dock-first", "/dock-repeat"]) {
				expect(await session.prompt(command)).toMatchObject({ agentInvoked: false, status: "completed" });
			}
		}
		async function turn(input: string, ...expected: typeof first[]) {
			const count = capture.requests().length;
			const frameCount = session.frames().length;
			expect(await session.prompt(input)).toMatchObject({ agentInvoked: true, status: "completed" });
			const requests = capture.requests().slice(count);
			expect(requests).toHaveLength(1);
			const messages = providerMessages(requests[0]!);
			expect(messages.filter(message => !message.content.trim() || message.parts.some(part => !part.trim()))).toEqual([]);
			// Prior replies delimit replayed history even when two successive inputs are identical.
			const transcript = messages.map(message => message.content).join("\n");
			const current = transcript.slice(Math.max(0, transcript.lastIndexOf(DEFAULT_CAPTURE_REPLY_TEXT)));
			expect(current).toContain(input);

			const { data } = await session.request({ type: "get_state" });
			if (!data || typeof data !== "object" || !("sessionFile" in data) || typeof data.sessionFile !== "string") {
				throw new Error("OMP did not report the active session file");
			}
			const file = data.sessionFile;
			const log = session.sessionLog(file);
			expect(log.unparsed).toEqual([]);
			const user = log.entries.filter(({ type, message }) => type === "message" && message &&
				typeof message === "object" && "role" in message && message.role === "user").pop();
			if (!user || typeof user.id !== "string") throw new Error("Missing native user message");
			expect(JSON.stringify(user.message)).toContain(input);
			const added = log.entries.slice(log.entries.indexOf(user) + 1).filter(entry => entry.type === "custom_message");
			expect(added).toHaveLength(expected.length);
			for (const slot of expected) expect(added).toContainEqual(expect.objectContaining(slot));
			for (const slot of [first, repeat]) {
				expect(current.split(slot.content).length - 1).toBe(expected.includes(slot) ? 1 : 0);
				expect(transcript.split(slot.content).length - 1).toBe(customMessages(log.entries, slot.customType).length);
			}
			const feedback = session.frames().slice(frameCount)
				.filter(frame => frame.type === "extension_ui_request" && frame.method === "notify")
				.map(frame => String(frame.message)).join("\n");
			return { file, userId: user.id, feedback };
		}
		try {
			await toggleBoth();
			// P10/P11: the other extension still contributes, and neither diagnostic channel leaks the input or error.
			const failed = await turn(`repeat fault ${sensitive}`, repeat);
			const miss = await turn("unrelated request");
			expect(miss.feedback).not.toMatch(/prompt condition/i);
			// P3/P4: repeat adds 1,0,1 across failure/miss/hit; first adds 0,1,0 across miss/hit/hit.
			const spent = await turn(match, first, repeat);
			await turn(match, repeat);

			// P6/P9: branch before the first hit. Leave this branch enabled but still awaiting its first contribution.
			expect((await session.request({ type: "branch", entryId: spent.userId })).data).toMatchObject({ cancelled: false });
			await toggleBoth();
			const pending = await turn(match);
			expect(pending.file).not.toBe(spent.file);
			await toggleBoth();
			expect((await session.request({ type: "switch_session", sessionPath: spent.file })).data).toMatchObject({ cancelled: false });
			expect((await turn(match, repeat)).file).toBe(spent.file);
			expect((await session.request({ type: "switch_session", sessionPath: pending.file })).data).toMatchObject({ cancelled: false });
			expect((await turn(match, first, repeat)).file).toBe(pending.file);

			const exit = await session.stop();
			expect(exit).toMatchObject({ exitCode: 0, timedOut: false });
			for (const diagnostic of [failed.feedback, exit.stderr]) {
				expect(diagnostic).toMatch(/prompt condition/i);
				expect(diagnostic).toContain("dock-first");
				expect(diagnostic).toContain("primer");
				for (const secret of [sensitive, "DOCK-THROWN-SECRET", first.content]) expect(diagnostic).not.toContain(secret);
			}
		} finally {
			await session.stop();
		}
	} finally {
		capture.stop();
		runRoot.dispose();
	}
}, 180_000);
