import { bool, method, nul, obj, Session, SessionId } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { codebase } from "./plugin.ts";

export const Prompt = codebase.entry<{ identity: string }>("prompt");
export const Control = codebase.remote("control", {
	version: 1,
	params: { session: SessionId, conversation: ConversationKey },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { enabled: bool(), inherited: bool() },
	methods: { setEnabled: method(obj({ enabled: bool() }), nul()) },
	ticks: {
		read: { gives: ["enabled", "inherited"] },
		configure: { gives: ["setEnabled"] },
	},
});
