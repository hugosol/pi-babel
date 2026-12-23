/** Operator feedback uses the framework notification channel, never model context. */
import type { FeedbackLevel, FeedbackTransport } from "../../../framework/interface/feedback";
import type { FailureAction } from "./panel/failure-budget";

/** One text this extension publishes, at the severity the outcome carries. */
export interface ExtensionFeedback {
	readonly level: FeedbackLevel;
	readonly message: string;
}

/** Safe registration diagnostics, without response bodies or transport error text. */
export type RegistrationFailure =
	| { readonly kind: "transport" | "configuration" | "cancelled" }
	| { readonly kind: "timeout"; readonly timeoutMs: number }
	| { readonly kind: "http"; readonly status: number; readonly code?: string }
	| { readonly kind: "invalid-receipt"; readonly status: number };

// Only known protocol codes are displayed; server bodies and transport errors may contain credentials.
const REGISTRATION_REJECTIONS: Readonly<Record<string, string>> = {
	forbidden: "登记仅接受本机来源，请检查连接地址与转发配置",
	"invalid-native-session": "原生会话信息无效，请核对扩展与后端版本",
	"invalid-agent-credentials": "登记携带了无效接入凭据",
	"launch-mismatch": "启动目标与原生会话不匹配",
	"agent-role-conflict": "Agent 业务角色与本次发起冲突",
	"agent-role-unverified": "后端无法核实 Agent 业务角色，请检查后端日志",
	"entropy-unavailable": "后端无法签发接入凭据，请检查后端日志",
};

function registrationFailureMessage(failure: RegistrationFailure): string {
	switch (failure.kind) {
		case "transport": return "连接失败，请检查面板地址和监听状态";
		case "timeout": return `登记请求超时（${failure.timeoutMs}ms），请检查后端响应；远端登记结果未确认`;
		case "configuration": return "HTTP 请求配置无效，请检查 connect-argo 配置";
		case "cancelled": return "登记请求已取消；远端登记结果未确认";
		case "invalid-receipt": return `HTTP ${failure.status}，登记回执无效，请核对扩展与后端版本`;
		case "http": {
			const reason = failure.code !== undefined && Object.prototype.hasOwnProperty.call(REGISTRATION_REJECTIONS, failure.code) ? REGISTRATION_REJECTIONS[failure.code] : undefined;
			if (reason) return `HTTP ${failure.status}（${failure.code}），${reason}`;
			if (failure.status === 404) return "HTTP 404，登记接口 /api/sessions/events 不存在，请核对面板地址与后端版本";
			if (failure.status === 403) return "HTTP 403，后端拒绝登记，请检查本机来源限制";
			return `HTTP ${failure.status}，后端拒绝登记，请检查后端日志`;
		}
	}
}

export type FeedbackInput =
	| { readonly trigger: "arm"; readonly register: { readonly onlineCount: number } }
	| { readonly trigger: "arm-failed"; readonly failure: RegistrationFailure }
	| { readonly trigger: "off"; readonly enabledBefore: boolean; readonly releaseConfirmed: boolean }
	| { readonly trigger: "disconnecting" | "ungrouped" | "occupied" | "session-occupied" | "history-unavailable" }
	| { readonly trigger: "connection-revoked" }
	| { readonly trigger: "push-failure"; readonly action: FailureAction }
	| { readonly trigger: "unknown-argument"; readonly argument: string }
	| { readonly trigger: "no-ui"; readonly hasUI: boolean }
	| { readonly trigger: "subagent" };

/** Returns the notification for one outcome, or undefined for a silent outcome. */
export function selectFeedback(input: FeedbackInput): ExtensionFeedback | undefined {
	switch (input.trigger) {
		case "arm":
			return { level: "info", message: `已接入 Pi-Argonauts 面板（当前 ${input.register.onlineCount} 个在线会话）` };

		case "arm-failed":
			return { level: "error", message: `无法连接 Pi-Argonauts，未启用；${registrationFailureMessage(input.failure)}` };

		case "off":
			// A confirmed remote release is separate from stopping locally.
			// An `off` for a session that was not connected happened to nothing, so it says nothing.
			if (!input.enabledBefore) return undefined;
			return input.releaseConfirmed
				? { level: "info", message: "已断开 Pi-Argonauts 面板" }
				: { level: "error", message: "已在本地断开 Pi-Argonauts；远端注销未确认" };

		case "connection-revoked":
			return { level: "error", message: "Pi-Argonauts 接入已失效；如需重新接入，请运行 /connect-argo" };

		case "history-unavailable":
			return { level: "error", message: "原生会话记录保存失败，未接入 Pi-Argonauts；请检查面板存储后重试" };

		case "ungrouped":
			return { level: "warning", message: "原生会话记录已保留，但未确定 Agent 分组；可重新运行 /connect-argo 重试" };

		case "occupied":
			return { level: "error", message: "当前 Agent 已由另一业务会话占用，未接入 Pi-Argonauts" };

		case "session-occupied":
			return { level: "error", message: "当前原生会话已被占用，未接入 Pi-Argonauts" };

		case "disconnecting":
			// K: a new activation arrived while the unregister the operator asked for is still on
			// the wire. It is not queued; the operator can run the command again once it settles.
			return { level: "error", message: "正在断开 Pi-Argonauts 面板，请稍后重试" };

		case "push-failure":
			// E / F, and the silence between them: the first failure of an outage announces it once,
			// the failure that exhausts the budget announces the end of the connection, and every
			// failure the segment has already accounted for says nothing at all.
			if (input.action === "notify-first") {
				return { level: "error", message: "与 Pi-Argonauts 面板连接中断；若持续失败将自动断开" };
			}
			if (input.action === "notify-disarm") {
				return { level: "error", message: "与 Pi-Argonauts 连接中断，已断开；重新执行 /connect-argo 可重连" };
			}
			return undefined;

		case "unknown-argument":
			// H: the argument is echoed as the user typed it — the framework's normalization carries
			// the text, and this extension never reinterprets it — and the hint names the command's
			// one word form.
			return {
				level: "error",
				message: `未知参数「${input.argument}」；用法：/connect-argo（接入 Pi-Argonauts 面板）或 /connect-argo off（断开）。`,
			};

		case "no-ui":
			// I: a session with no UI is told the mode supports no panel; the level travels with the
			// message, and the framework's channel puts it on stderr because there is no UI to notify.
			return input.hasUI ? undefined : { level: "error", message: "当前模式无 UI，不支持接入面板" };

		case "subagent":
			// J: a subagent never registers on the panel, and the refusal is deliberately silent —
			// the framework's owner scope would keep its delivery from reaching this extension at all,
			// and this one adds no words to that decision.
			return undefined;
	}
}

/**
 * Publishes whatever a trigger has to say, through the transport the caller's delivery or retained
 * capability carries.
 *
 * This is the one place a caller touches the feedback channel: it asks the table and says what the
 * table chose, and a trigger whose answer is `undefined` publishes nothing. Reading it the same way
 * everywhere is what keeps a caller from deciding a severity, a wording or a silence of its own.
 */
export function publishFeedback(transport: FeedbackTransport, input: FeedbackInput): void {
	const feedback = selectFeedback(input);
	if (feedback !== undefined) transport.notify(feedback.level, feedback.message);
}
