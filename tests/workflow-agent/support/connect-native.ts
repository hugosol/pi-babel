import { PiSession } from "../../harness-dock/pi-session";
import type { ControlledSession } from "../../harness-dock/session";

/** Request fresh admission through the installed native command. No startup proof is supplied. */
export async function connectNativeAgent(session: ControlledSession | PiSession): Promise<void> {
	const mark = session.frames().length;
	const connected = (frame: Readonly<Record<string, unknown>>) => frame.type === "extension_ui_request"
		&& frame.method === "notify" && typeof frame.message === "string" && frame.message.startsWith("已接入 Pi-Argonauts 面板");
	const submitted = await session.request({ type: "prompt", message: "/connect-argo" });
	if (!submitted.success) throw new Error("Native /connect-argo command was refused");
	const confirmation = session instanceof PiSession
		? await session.frameSince(mark, connected, "fresh Agent connected", 10_000)
		: await session.awaitFrame(frame => session.frames().indexOf(frame) >= mark && connected(frame), "fresh Agent connected", 10_000);
	if (!confirmation) throw new Error("Native /connect-argo did not confirm a fresh Agent");
}
