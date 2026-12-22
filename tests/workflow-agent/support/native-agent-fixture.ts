import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../harness-dock/baseline";

interface Registration {
	readonly sessionId: string;
	readonly agentId: string;
	readonly token: string;
}

const registrationFiles = new Map<string, string>();
const fixtureAgentPrefix = "fixture-agent-";

export function setNativeRegistrationFile(endpoint: string, file: string | undefined): void {
	if (file === undefined) registrationFiles.delete(endpoint);
	else registrationFiles.set(endpoint, file);
}

export function nativeRegistrationFile(endpoint: string): string | undefined {
	return registrationFiles.get(endpoint);
}

/** The controlled Herdr CLI publishes this receipt in the invocation-owned fixture directory. */
export function admittedFixtureAgent(file: string, sessionId: string): Registration | undefined {
	if (!existsSync(file)) return undefined;
	return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as Registration)
		.reverse().find(row => row.sessionId === sessionId);
}

/** Role-only docks use a controlled protocol peer or the paired Herdr CLI's real admission. */
export function deployRoleAdmission(deployment: string, endpoint: string): string {
	const shared = "extensions/agent-connection.ts";
	cpSync(join(REPO_ROOT, shared), join(deployment, shared));
	const receiptFile = nativeRegistrationFile(endpoint);
	const extension = join(deployment, "workflow-dock-admission.ts");
	writeFileSync(extension, `import { existsSync, readFileSync } from "node:fs";
import { agentCredentials, currentAgentConnection, openAgentConnection } from "./extensions/agent-connection";
import { nativeSessionScope } from "./framework/behaviors/input-readiness";
const receiptFile = ${JSON.stringify(receiptFile ?? null)};
export default function(host) {
	let lease;
	function admit(_event, ctx) {
		const sessionId = ctx.sessionManager.getSessionId();
		const scope = nativeSessionScope(ctx.sessionManager);
		if (currentAgentConnection(scope, sessionId)) return;
		lease?.close();
		const receipt = receiptFile === null ? { agentId: ${JSON.stringify(fixtureAgentPrefix)} + sessionId, token: "controlled-workflow-token" }
			: existsSync(receiptFile) && readFileSync(receiptFile, "utf8").split(/\\r?\\n/).filter(Boolean).map(line => JSON.parse(line)).reverse().find(row => row.sessionId === sessionId);
		if (!receipt) return;
		lease = openAgentConnection(scope, sessionId, agentCredentials(receipt.agentId, receipt.token), { business: true, roleReadiness: "transport-only" });
	}
	host.on("before_agent_start", admit);
	host.on("input", admit);
	host.on("session_shutdown", () => lease?.close());
}
`);
	return extension;
}
