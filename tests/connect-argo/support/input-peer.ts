import type { InputSubmission } from "../../../framework/interface";

// Independent panel implementation using Web Crypto, including the response-to-request binding.
export async function sealInput(token: string, body: unknown) {
	const key = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", Buffer.from(token)), "AES-GCM", false, ["encrypt", "decrypt"]);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: Buffer.from("connect-argo/input/v1") }, key, Buffer.from(JSON.stringify(body)));
	const packet = Buffer.concat([iv, new Uint8Array(sealed)]);
	return {
		post: (port: number, headers = {}, path: "/input" | "/compact" = "/input") => fetch(`http://127.0.0.1:${port}${path}`, {
			method: "POST", headers: { "content-type": "application/octet-stream", ...headers }, body: packet,
			redirect: "error", keepalive: false, signal: AbortSignal.timeout(8_000),
		}),
		async result(response: Response): Promise<InputSubmission> {
			if (response.status !== 200) throw new Error(`Unauthenticated input response: ${response.status}`);
			const bytes = new Uint8Array(await response.arrayBuffer());
			const additionalData = Buffer.concat([Buffer.from("connect-argo/result/v1"), iv]);
			const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData }, key, bytes.subarray(12));
			return JSON.parse(new TextDecoder().decode(plain));
		},
	};
}

export async function deliver(port: number, token: string, body: unknown) {
	const request = await sealInput(token, body);
	return request.result(await request.post(port));
}
