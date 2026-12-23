import { readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { FileBinding, NativeWorkflowOptions } from "../../../entrypoints/pi-durable/durable-workflow";

export function nativeFiles(directory: string): Pick<NativeWorkflowOptions, "prepareFiles" | "checkFiles"> {
	async function checkFiles({ files, unique }: { files: FileBinding[]; unique: boolean }) {
		const identities = new Map<string, string>();
		for (const { id, path } of files) {
			if (!isAbsolute(path)) throw new Error(`file-unreadable: ${id} ${path}`);
			const info = await stat(path, { bigint: true }).catch(() => undefined);
			if (!info?.isFile()) throw new Error(`file-unreadable: ${id} ${path}`);
			await readFile(path);
			const key = `${info.dev}:${info.ino}`;
			if (unique && identities.has(key)) throw new Error(`file-binding-conflict: ${identities.get(key)} and ${id}`);
			identities.set(key, id);
		}
	}
	return {
		checkFiles,
		async prepareFiles({ callId, variables, inputBindings, files, parameters }) {
			const bindings = (files ?? []).map(file => ({ ...file, id: inputBindings[file.id] }));
			for (const [index, variable] of variables.entries()) {
				const { id } = variable;
				if (bindings.some(file => file.id === id)) continue;
				const input = Object.keys(inputBindings).find(key => inputBindings[key] === id);
				const value = input === undefined ? undefined : parameters?.[input];
				const initial = value === undefined ? variable.default : { text: value };
				if (!initial) continue;
				if ("path" in initial) bindings.push({ id, path: join(directory, initial.path) });
				else {
					const path = join(directory, `${encodeURIComponent(callId)}-${index}.txt`);
					await writeFile(path, initial.text, { flag: "wx" });
					bindings.push({ id, path });
				}
			}
			await checkFiles({ files: bindings, unique: true });
			return bindings;
		},
	};
}
