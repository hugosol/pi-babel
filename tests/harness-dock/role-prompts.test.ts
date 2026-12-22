import { expect, test } from "bun:test";
import { customMessages } from "./session-log";
import { promptDock, providerMessages, roleGuidance } from "../workflow-agent/support/prompt-dock";

for (const role of ["node", "chief-report"] as const) {
	test(`P26 ${role} Prompt identity is persisted once and ordinary rounds and switches do not reset it`, async () => {
		const dock = await promptDock(role);
		try {
			expect((await dock.session.prompt("FIRST-ENABLED-WORK-26")).status).toBe("completed");
			const guide = roleGuidance(dock.capture.requests()[0]!, role);
			const firstLog = dock.session.sessionLog();
			const identity = role === "node" ? "node-agent:tools" : "chief-report:tools";
			const first = customMessages(firstLog.entries, identity);
			expect(first).toHaveLength(1);
			expect(first[0]).toMatchObject({ content: guide, display: false });
			expect((await dock.session.prompt("ORDINARY-WORK-26")).status).toBe("completed");
			expect(customMessages(dock.session.sessionLog(firstLog.file).entries, identity)).toEqual(first);
			expect(providerMessages(dock.capture.requests()[dock.capture.requests().length - 1]!).filter(message => message.content === guide)).toHaveLength(1);
			expect((await dock.session.request({ type: "new_session" })).success).toBe(true);
			expect((await dock.session.prompt("OTHER-OWNER-WORK-26")).status).toBe("completed");
			expect(customMessages(dock.session.sessionLog().entries, identity)).toHaveLength(0);
			expect(providerMessages(dock.capture.requests()[dock.capture.requests().length - 1]!).some(message => message.content === guide)).toBe(false);
			expect((await dock.session.request({ type: "switch_session", sessionPath: firstLog.file })).success).toBe(true);
			expect((await dock.session.prompt("RETURNED-OWNER-WORK-26")).status).toBe("completed");
			expect(customMessages(dock.session.sessionLog(firstLog.file).entries, identity)).toEqual(first);
			expect(providerMessages(dock.capture.requests()[dock.capture.requests().length - 1]!).filter(message => message.content === guide)).toHaveLength(1);
		} finally { await dock.close(); }
	}, 300_000);
}
