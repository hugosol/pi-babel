import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { InputSubmission, SkillInvocation, WorkingInputMode } from "../../../../framework/interface";
import type { AgentConnection } from "../../../agent-connection";
import type { Compaction, CompactResult } from "./compaction";

export interface InputBinding {
	submitSkill(sessionId: string, skill: SkillInvocation, signal?: AbortSignal): Promise<InputSubmission>;
	submitText(sessionId: string, text: string, mode?: WorkingInputMode, signal?: AbortSignal): Promise<InputSubmission>;
}

interface Admission {
	readonly key: Buffer;
	readonly connection: AgentConnection;
	readonly binding: InputBinding;
	readonly compaction: Compaction;
	readonly harness: string;
	readonly seen: Set<string>;
}

function open(key: Buffer, packet: Buffer): unknown {
	const cipher = createDecipheriv("aes-256-gcm", key, packet.subarray(0, 12));
	cipher.setAAD(Buffer.from("connect-argo/input/v1"));
	cipher.setAuthTag(packet.subarray(-16));
	return JSON.parse(Buffer.concat([cipher.update(packet.subarray(12, -16)), cipher.final()]).toString());
}

function seal(key: Buffer, requestNonce: Buffer, result: CompactResult): Buffer {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.concat([Buffer.from("connect-argo/result/v1"), requestNonce]));
	return Buffer.concat([nonce, cipher.update(JSON.stringify(result)), cipher.final(), cipher.getAuthTag()]);
}

function isSkill(value: unknown): value is SkillInvocation {
	if (!value || typeof value !== "object") return false;
	const { name, args, instructions } = value as Record<string, unknown>;
	return typeof name === "string" && !!name.trim() && typeof args === "string" && typeof instructions === "string";
}

async function receive(request: IncomingMessage, response: ServerResponse, admission: Admission | undefined) {
	if (!admission || request.method !== "POST" || (request.url !== "/input" && request.url !== "/compact") || request.headers.origin !== undefined
		|| request.headers["content-type"] !== "application/octet-stream" || request.headers.host !== `127.0.0.1:${request.socket.localPort}`) {
		response.writeHead(403).end();
		return;
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		if (size > 8 * 1024 * 1024) { response.writeHead(413).end(); return; }
		chunks.push(chunk);
	}
	const packet = Buffer.concat(chunks, size);
	const { key, connection, binding } = admission;
	let body: unknown;
	try { body = open(key, packet); }
	catch { response.writeHead(403).end(); return; }
	const id = packet.toString("hex", 0, 12);
	const { agentId, harness, sessionId, input, mode } = (body ?? {}) as Record<string, unknown>;
	let result: CompactResult;
	if (connection.signal.aborted) {
		result = { status: "rejected", reason: "[INPUT_CANCELLED] The connection closed before input validation. Check the original connection." };
	} else if (connection.sessionId !== sessionId) {
		result = { status: "rejected", reason: "[SESSION_MISMATCH] The requested native session does not match this connection. Check the input target." };
	} else if (connection.agentId !== agentId || admission.harness !== harness) {
		result = { status: "rejected", reason: "[TARGET_MISMATCH] The requested Agent or harness does not match this connection. Check the input target." };
	} else if (admission.seen.has(id)) {
		result = { status: "rejected", reason: "Repeated input request." };
	} else if (request.url === "/compact") {
		admission.seen.add(id);
		result = Object.keys(body as object).length === 4 && mode !== undefined
			? await admission.compaction.submit(mode)
			: { status: "rejected", reason: "Invalid compaction request." };
	} else if ((typeof input !== "string" && !isSkill(input)) || (mode !== undefined && mode !== "followUp" && mode !== "steer")) {
		result = { status: "rejected", reason: "Invalid input or mode." };
	} else {
		admission.seen.add(id);
		if (typeof input === "string") result = await binding.submitText(sessionId, input, mode, connection.signal);
		else if (mode === "steer") result = { status: "rejected", reason: "Skill invocation does not support steer." };
		else result = await binding.submitSkill(sessionId, input, connection.signal);
	}
	response.writeHead(200, { "content-type": "application/octet-stream" }).end(seal(key, packet.subarray(0, 12), result));
}

/** Bind before registration but accept nothing until this exact attempt has a receipt. */
export function listenForInput(stopped: AbortSignal) {
	let admission: Admission | undefined;
	const server = createServer((request, response) => {
		void receive(request, response, admission).catch(() => response.destroy());
	});
	const close = () => { if (server.listening) server.close(); };
	const ready = Promise.withResolvers<number | undefined>();
	const bound = () => {
		const address = server.address();
		if (stopped.aborted) close();
		else stopped.addEventListener("abort", close, { once: true });
		ready.resolve(address && typeof address !== "string" ? address.port : undefined);
	};
	server.on("error", () => { close(); ready.resolve(undefined); });
	try {
		server.listen(0, "127.0.0.1");
		server.unref();
		// Bun can bind synchronously; Node resolves the numeric address on the next tick.
		if (server.listening) bound();
		else server.once("listening", bound);
	} catch {
		close();
		ready.resolve(undefined);
	}
	return {
		port: ready.promise,
		close,
		admit(connection: AgentConnection, token: string, harness: string, binding: InputBinding, compaction: Compaction) {
			admission = { connection, harness, compaction, seen: new Set(), key: createHash("sha256").update(token).digest(), binding };
			connection.signal.addEventListener("abort", close, { once: true });
		},
	};
}
