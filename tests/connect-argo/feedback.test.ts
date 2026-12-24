/** Operator notifications and silent outcomes. Registration diagnostics also run through arm.test.ts. */
import { describe, expect, test } from "bun:test";
import { type FeedbackInput, selectFeedback } from "../../extensions/connect-argo/shared-logic/feedback";

/** What one trigger says: a text at a severity, or nothing at all. */
type Answer = { readonly level: "info" | "warning" | "error"; readonly message: string } | undefined;

/** One row of the frozen table, with the letter the behavior baseline gives it. */
interface Row {
	readonly letter: string;
	readonly label: string;
	readonly input: FeedbackInput;
	readonly says: Answer;
}

/** Representative connection, disconnection, and command outcomes. */
const ROWS: readonly Row[] = [
	{
		letter: "A",
		label: "an arm the panel registered, with the online count it reported",
		input: { trigger: "arm", register: { onlineCount: 3 } },
		says: { level: "info", message: "已接入 Pi-Argonauts 面板（当前 3 个在线会话）" },
	},
	{
		letter: "B",
		label: "an arm no panel registered: this session is not being monitored",
		input: { trigger: "arm-failed", failure: { kind: "transport" } },
		says: { level: "error", message: "无法连接 Pi-Argonauts，未启用；连接失败，请检查面板地址和监听状态" },
	},
	{
		letter: "C",
		label: "an off the panel answered",
		input: { trigger: "off", enabledBefore: true, releaseConfirmed: true },
		says: { level: "info", message: "已断开 Pi-Argonauts 面板" },
	},
	{
		letter: "D",
		label: "an off the panel never answered",
		input: { trigger: "off", enabledBefore: true, releaseConfirmed: false },
		says: { level: "error", message: "已在本地断开 Pi-Argonauts；远端注销未确认" },
	},
	{
		letter: "E",
		label: "the first failure of an outage, announced once",
		input: { trigger: "push-failure", action: "notify-first" },
		says: { level: "error", message: "与 Pi-Argonauts 面板连接中断；若持续失败将自动断开" },
	},
	{
		letter: "F",
		label: "the failure that exhausts the budget: the connection ended and needs the command again",
		input: { trigger: "push-failure", action: "notify-disarm" },
		says: { level: "error", message: "与 Pi-Argonauts 连接中断，已断开；重新执行 /connect-argo 可重连" },
	},
	{
		letter: "G",
		label: "the backend revoked the current Agent connection",
		input: { trigger: "connection-revoked" },
		says: { level: "error", message: "Pi-Argonauts 接入已失效；如需重新接入，请运行 /connect-argo" },
	},
	{
		letter: "H",
		label: "an argument the command surface does not recognize, echoed as typed",
		input: { trigger: "unknown-argument", argument: "offline" },
		says: {
			level: "error",
			message: "未知参数「offline」；用法：/connect-argo（接入 Pi-Argonauts 面板）或 /connect-argo off（断开）。",
		},
	},
	{
		letter: "I",
		label: "a session whose mode has no UI at all",
		input: { trigger: "no-ui", hasUI: false },
		says: { level: "error", message: "当前模式无 UI，不支持接入面板" },
	},
	{
		letter: "J",
		label: "a subagent, whose refusal is deliberately silent",
		input: { trigger: "subagent" },
		says: undefined,
	},
	{
		// The one row the registration deepening adds: an activation refused while the unregister
		// the operator asked for is still on the wire. It is a refusal with words and no state.
		letter: "K",
		label: "a new activation while the requested unregister is still in flight",
		input: { trigger: "disconnecting" },
		says: { level: "error", message: "正在断开 Pi-Argonauts 面板，请稍后重试" },
	},
];

/** The inputs the table answers with nothing, and why each of them is silent. */
const SILENCES: ReadonlyArray<readonly [string, FeedbackInput]> = [
	["an off for a session that was not connected", { trigger: "off", enabledBefore: false, releaseConfirmed: false }],
	[
		"an off for a session that was not connected, whatever the panel answered",
		{ trigger: "off", enabledBefore: false, releaseConfirmed: true },
	],
	["a failure the segment has already accounted for", { trigger: "push-failure", action: "silent" }],
	["a refusal of a session that does have a UI", { trigger: "no-ui", hasUI: true }],
];

describe("operator notifications describe connection outcomes", () => {
	for (const { letter, label, input, says } of ROWS) {
		test(`${letter}: ${label}`, () => {
			expect(selectFeedback(input)).toEqual(says);
		});
	}

	test("the usage error names `off`, the one word form this command has", () => {
		// The baseline wrote `offline` here; the migration made `off` the command's own word and the
		// hint follows it, so the text names the form that exists and no other.
		const answer = selectFeedback({ trigger: "unknown-argument", argument: "offline" });
		expect(answer?.message).toContain("/connect-argo off（断开）");
		expect(answer?.message).not.toContain("offline（断开）");
	});
});

describe("the table's silences are its own answers, not absent calls (E16, P37)", () => {
	for (const [label, input] of SILENCES) {
		test(`${label} publishes nothing`, () => {
			expect(selectFeedback(input)).toBeUndefined();
		});
	}
});


