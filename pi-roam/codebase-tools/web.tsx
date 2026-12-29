import { defineFacet, type SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, composerPart, entryRenderer } from "@earendil-works/pi-roam/v1/web/transcript";
import { Control, Prompt } from "./contract.ts";
import { codebase } from "./plugin.ts";
import css from "./toggle.module.css";

function Button({ where: { session, conversation } }: ComposerButtonProps) {
	if (!session || !conversation) return null;
	return <Toggle key={session + ":" + conversation} session={session} conversation={conversation} />;
}

function Toggle(params: { session: SessionId; conversation: ConversationKey }) {
	const hold = useHeld(Control, params, ["enabled", "inherited"] as const);
	const edit = hold.kind === "ready" ? hold.held.can.configure : undefined;
	const action = useAction(edit);
	if (hold.kind === "failed")
		return (
			<span role="alert" title={hold.error}>
				Codebase !
			</span>
		);
	if (hold.kind !== "ready" || !hold.held.can.read) return null;
	const { enabled, inherited } = hold.held.data;
	const hint = inherited ? "跟随主对话" : !edit ? "需要会话配置权限" : "切换后从下一轮生效";
	const label = `Codebase Tools 提示词：${enabled ? "已开启" : "已关闭"}（${hint}）`;
	return (
		<button
			type="button"
			className={css.toggle}
			title={action.error ?? label}
			aria-label="Codebase Tools 提示词"
			aria-pressed={enabled}
			aria-busy={action.pending}
			disabled={inherited || !edit || action.pending}
			onClick={() => edit && void action.run((ctx) => edit.setEnabled({ enabled: !enabled }, ctx))}
		>
			<svg
				viewBox="0 0 20 20"
				width="16"
				height="16"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.6"
				aria-hidden="true"
			>
				<path d="M10 7v3M4 13v-3h12v3" />
				<rect x="7.5" y="2" width="5" height="5" rx="1.3" />
				<rect x="1.5" y="13" width="5" height="5" rx="1.3" />
				<rect x="13.5" y="13" width="5" height="5" rx="1.3" />
			</svg>
			{action.pending ? "…" : enabled ? "开" : "关"}
			{action.error && <span role="alert">!</span>}
		</button>
	);
}

export default defineFacet((_host, self) => {
	composerPart(self, { slot: "controls", part: codebase.id("toggle"), component: Button });
	entryRenderer(self, Prompt, () => null);
});
