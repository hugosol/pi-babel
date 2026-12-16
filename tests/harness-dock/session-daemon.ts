/** Run in a separate Bun process with only this fixture's daemon directory. */
import { dlopen } from "bun:ffi";

const [client, directory] = process.argv.slice(2);
if (!client || !directory || process.env.OMP_DAEMON_DIR !== directory || process.env.OMP_DAEMON_TCP) {
	throw new Error("Missing isolated daemon address");
}
// Resolve against the operator-selected OMP_CLI installation, not this repo's dependencies.
const { daemonClient } = await import(client);
const peer = await daemonClient("startup-only");
{
	const kernel = dlopen("kernel32.dll", {
		OpenProcess: { args: ["u32", "bool", "u32"], returns: "u64" },
		WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
		CloseHandle: { args: ["u64"], returns: "bool" },
	});
	// Acquire SYNCHRONIZE before shutdown: a closed database alone does not
	// show that Windows has released the process's cwd and loaded DLLs.
	const handle = kernel.symbols.OpenProcess(0x100000, false, peer.welcome.daemon.pid);
	try {
		if (!handle) throw new Error("Cannot observe the isolated OMP daemon process");
		process.stdout.write(Uint8Array.of(1));
		await Bun.stdin.text();
		await peer.request({ op: "shutdown" });
		peer.close();
		if (kernel.symbols.WaitForSingleObject(handle, 10_000) !== 0) throw new Error("OMP daemon did not exit");
		if (process.env.PSTACK_SETUP_EVIDENCE_DIR) {
			console.error(JSON.stringify({ daemon: peer.welcome.daemon.pid, directory, exitConfirmedByHandle: true }));
		}
	} finally {
		if (handle) kernel.symbols.CloseHandle(handle);
		kernel.close();
	}
}
