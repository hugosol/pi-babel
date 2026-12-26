import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { deployRoleAdmission } from "./native-agent-fixture";
import { join } from "node:path";
import { REPO_ROOT } from "../../harness-dock/baseline";
import { resolveInstalledOmp } from "../../harness-dock/installed-omp";
import { type CaptureServer, type CapturedRequest, startCaptureServer } from "../../harness-dock/capture-server";
import { DOCK_CAPTURE_BASE_URL_ENV, DOCK_MODEL_SELECTOR } from "../../harness-dock/fixtures/extension-root/provider";
import { type RunRoot, createRunRoot } from "../../harness-dock/run-root";
import { ControlledSession } from "../../harness-dock/session";

export interface RoleDock {
	readonly root: RunRoot;
	readonly session: ControlledSession;
	readonly capture: CaptureServer;
	select(name: string, params: unknown): void;
	close(): Promise<void>;
}

export type DockRole = "node" | "chief-report";

export function roleEntrypoint(deployment: string, host: "omp" | "pi", role: DockRole): string {
	return join(deployment, `entrypoints/${host}-auto/${role === "node" ? "node-agent" : role}.ts`);
}

/** S1: shipped automatic role entries, real OMP Prompt/history, controlled provider only. */
export async function promptDock(role: DockRole, options: {
	/** undefined preserves shipped configuration; null exercises a missing deployment file. */
	config?: string | null;
	/** Place valid but wrong files in cwd and ID-derived directories before loading. */
	misleadingConfig?: string;
	/** Fault only the external native tool context; production role code remains real. */
	missingNativeIdentity?: boolean;
	/** Observe the actual public Session/Owner facts without altering them. */
	observeIdentity?: boolean;
	/** Exercise the host's real headless extension context. */
	headless?: boolean;
	/** Keep native confirmation tests away from the user's OS home/config roots. */
	isolatedHome?: boolean;
} = {}): Promise<RoleDock> {
	const root = createRunRoot(`role-prompt-${role}`);
	const deployment = join(root.path, "deployment");
	for (const tree of ["framework", "adapters", "extensions/workflow-agent", "entrypoints"]) {
		cpSync(join(REPO_ROOT, tree), join(deployment, tree), {
			recursive: true,
			// Live owner-access records (and their atomic staging files) are not deployment inputs.
			filter: candidate => candidate !== join(REPO_ROOT, "framework", ".runtime"),
		});
	}
	cpSync(join(REPO_ROOT, "node_modules/yaml"), join(deployment, "node_modules/yaml"), { recursive: true, dereference: true });
	const configPath = join(deployment, "extensions/workflow-agent/config.yaml");
	if (options.config === null) rmSync(configPath);
	else if (options.config !== undefined) writeFileSync(configPath, options.config);
	if (options.misleadingConfig !== undefined) {
		for (const base of [root.workDir, deployment]) {
			for (const id of ["workflow-agent", "node-agent", "chief-report"]) {
				if (base === deployment && id === "workflow-agent") continue;
				const directory = join(base, "extensions", id);
				mkdirSync(directory, { recursive: true });
				writeFileSync(join(directory, "config.yaml"), options.misleadingConfig);
			}
		}
	}
	let entry = roleEntrypoint(deployment, "omp", role);
	if (options.missingNativeIdentity) {
		const fixture = "tests/harness-dock/fixtures/workflow-missing-identity";
		cpSync(join(REPO_ROOT, fixture), join(deployment, fixture), { recursive: true });
		entry = join(deployment, fixture, "entrypoint.ts");
	}
	const doc = options.config === null ? undefined : parseDocument(readFileSync(configPath, "utf8"));
	const endpoint = doc?.errors.length === 0 ? doc.get("endpoint") : undefined;
	const extensions = [join(REPO_ROOT, "tests/harness-dock/fixtures/extension-root/provider.ts"), deployRoleAdmission(deployment, typeof endpoint === "string" ? endpoint : ""), entry];
	if (options.observeIdentity) {
		const fixture = "tests/harness-dock/fixtures/workflow-identity";
		cpSync(join(REPO_ROOT, fixture), join(deployment, fixture), { recursive: true });
		extensions.push(join(deployment, fixture, "entrypoint.ts"));
	}
	let next: { name: string; arguments: string } | undefined;
	const capture = startCaptureServer({ dir: root.captureDir, respond() {
		const selected = next; next = undefined;
		return selected ? { toolCall: selected } : undefined;
	} });
	let session: ControlledSession | undefined;
	try {
		const startup = { harness: await resolveInstalledOmp(), runRoot: root, extensions,
			extraArgs: options.headless ? ["--no-ui"] : [],
			model: DOCK_MODEL_SELECTOR, env: { [DOCK_CAPTURE_BASE_URL_ENV]: capture.baseUrl,
				...(options.isolatedHome ? { HOME: root.path, USERPROFILE: root.path, APPDATA: root.path, LOCALAPPDATA: root.path,
					XDG_CONFIG_HOME: root.path, XDG_DATA_HOME: root.path, XDG_STATE_HOME: root.path, XDG_CACHE_HOME: root.path } : {}) } };
		session = await ControlledSession.start(startup);
		return { root, get session() { return session!; }, capture,
			select(name: string, params: unknown) { next = { name, arguments: JSON.stringify(params) }; },
			async close() {
				try { await session!.stop(); } finally {
					// Opt-in artifacts are actual model requests and persisted sessions, never model-quality evidence.
					const evidence = process.env.WORKFLOW_PROMPT_EVIDENCE_DIR;
					if (evidence) {
						const destination = join(evidence, `${role}-${root.path.split(/[\\/]/).pop()}`);
						mkdirSync(destination, { recursive: true });
						cpSync(root.captureDir, join(destination, "captures"), { recursive: true });
						cpSync(root.sessionDir, join(destination, "sessions"), { recursive: true });
						writeFileSync(join(destination, "scope.txt"), "Real OMP; controlled provider. Not evidence of real-model task completion.\n");
					}
					capture.stop(); root.dispose();
				}
			},
		};
	} catch (error) { await session?.stop(); capture.stop(); root.dispose(); throw error; }
}

export function providerMessages(request: CapturedRequest): { role: string; content: string; parts: string[] }[] {
	const body = request.json;
	if (!body || typeof body !== "object" || !("messages" in body) || !Array.isArray(body.messages)) throw new Error("Missing provider messages");
	return body.messages.map((message: unknown) => {
		if (!message || typeof message !== "object" || !("role" in message) || typeof message.role !== "string" || !("content" in message)) throw new Error("Invalid provider message");
		const parts = typeof message.content === "string" ? [message.content] : Array.isArray(message.content) ? message.content.map((part: unknown) => {
			if (!part || typeof part !== "object" || !("text" in part) || typeof part.text !== "string") throw new Error("Invalid provider text part");
			return part.text;
		}) : [];
		return { role: message.role, content: parts.join(""), parts };
	});
}

const GUIDANCE_MARKERS = {
	node: "正常成果准备好后，调用 approve",
	"chief-report": "本次 Task 成果准备好后，调用 approve_and_report",
} as const;

export function roleGuidance(request: CapturedRequest, role: keyof typeof GUIDANCE_MARKERS): string {
	const messages = providerMessages(request).filter(message => message.content.includes(GUIDANCE_MARKERS[role]));
	if (messages.length !== 1) throw new Error(`Expected one actual ${role} Prompt contribution, received ${messages.length}`);
	return messages[0]!.content;
}
