import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { terminalScreen } from "../../scripts/support/terminal-screen";
import { customEntries, listSessionFiles, readSessionLog } from ".";
import { rustModeMarker, watchCargo, withRustDock } from "./support/rust-dock";

const cols = 120;
const rows = 32;

// Preserve the actual fixed-size terminal rows. The accompanying PTY recording
// retains the host's colors and cursor movements, which the cell reader strips.
function snapshot(lines: readonly string[]) {
	const text = lines.map((line, i) => `<text x="0" y="${16 + i * 20}">${Bun.escapeHTML(line)}</text>`).join("\n");
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${cols * 10}" height="${rows * 20}">
<rect width="100%" height="100%" fill="#141414"/>
<g xml:space="preserve" font-family="Consolas,monospace" font-size="16" fill="#eee">${text}</g></svg>`;
}

test("Rust P4/P6: the real OMP terminal shows one mode line above the editor only while enabled", async () => {
	await withRustDock("terminal", async dock => {
		const observations: object[] = [];
		const expectNoCargo = watchCargo(dock);
		const project = join(dock.root.workDir, "unsynced-project");
		mkdirSync(join(project, "src"), { recursive: true });
		writeFileSync(join(project, "Cargo.toml"), '[package]\nname="local"\nversion="1.0.0"\n[dependencies]\nunresolved="1.0"\n');
		writeFileSync(join(project, "src/lib.rs"), "");
		async function visit(label: string, enabled: boolean, toggles: readonly boolean[], resume?: string) {
			const screen = terminalScreen(cols, rows);
			const decoder = new TextDecoder();
			let recording = "";
			const terminal = new Bun.Terminal({ cols, rows, data(_, bytes) {
				const chunk = decoder.decode(bytes, { stream: true });
				recording += chunk;
				screen.feed(chunk);
			} });
			const child = Bun.spawn(dock.terminalCommand(resume), { cwd: dock.root.workDir, env: dock.env, terminal });
			async function observe(name: string, active: boolean, feedback?: string, cwd?: string) {
				const deadline = Date.now() + 10_000;
				const start = recording.length;
				if (feedback) terminal.write("/rust-mode\r");
				for (;;) {
					const lines = screen.lines();
					const editor = lines.findIndex(line => line.includes("╰─"));
					const visible = lines.filter(line => line.includes(rustModeMarker));
					const received = !feedback || Bun.stripANSI(recording.slice(start)).includes(feedback);
					const moved = !cwd || lines.some(line => line.includes("Dock Model") && line.includes(`${cwd} `));
					if (editor >= 0 && received && moved && (visible.length > 0) === active) {
						dock.save(`${name}.svg`, snapshot(lines));
						observations.push({ name, active, feedback, lines });
						expect(visible.map(line => line.trim())).toEqual(active ? [rustModeMarker] : []);
						if (active) expect(lines.indexOf(visible[0])).toBeLessThan(editor);
						expect(lines.join("\n")).not.toMatch(/sync-crate-skills|unsynced dependencies/i);
						return;
					}
					if (child.exitCode !== null || Date.now() >= deadline) throw new Error(`Missing ${name} at ${cols}x${rows}\n${lines.join("\n")}`);
					// ConPTY redraws arrive outside Bun's test clock.
					await Bun.sleep(20);
				}
			}
			try {
				await observe(label, enabled);
				if (label === "before-move") {
					terminal.write("/move unsynced-project\r");
					await observe("moved", true, undefined, "unsynced-project");
				}
				for (const active of toggles) await observe(`${label}-${active ? "on" : "off"}`, active, `Rust mode ${active ? "enabled" : "disabled"}`);
				expect(dock.requests()).toHaveLength(resume ? 1 : 0);
				// OMP omits empty conversations from the saved session list.
				if (label === "fresh") {
					terminal.write("E0382\r");
					const deadline = Date.now() + 10_000;
					while (!screen.lines().some(line => line.includes("dock-capture-reply"))) {
						if (child.exitCode !== null || Date.now() >= deadline) throw new Error(screen.lines().join("\n"));
						await Bun.sleep(20);
					}
				}
				terminal.write("/exit\r");
				const deadline = Date.now() + 6_000;
				while (child.exitCode === null && Date.now() < deadline) await Bun.sleep(20);
				expect(child.exitCode).toBe(0);
			} finally {
				if (child.exitCode === null) { child.kill(); await child.exited; }
				terminal.close();
				dock.save(`${label}.ansi`, recording);
				dock.save("screens.json", JSON.stringify({ cols, rows, observations }, null, 2));
			}
		}
		// /move relocates the session outside the explicit --session-dir bucket.
		await visit("before-move", true, []);
		await visit("fresh", true, [false, true]);
		const [file] = listSessionFiles(dock.root.sessionDir);
		expect(file).toBeDefined();
		await visit("resume-on", true, [false], file);
		await visit("resume-off", false, [], file);
		expectNoCargo();
		for (const name of ["Cargo.lock", "target", ".omp/rust-skills", ".gitignore"]) expect(existsSync(join(project, name))).toBe(false);
		expect(listSessionFiles(dock.root.sessionDir)).toEqual([file]);
		const { entries } = readSessionLog(dock.root.sessionDir, file);
		const messages = entries.filter(entry => entry.type === "message").map(entry => entry.message);
		expect(messages).toMatchObject([{ role: "user" }, { role: "assistant" }]);
		expect(JSON.stringify(messages)).not.toContain("Rust mode");
		expect(customEntries(entries, "rust-mode:state").map(entry => entry.data)).toEqual([true, false, true, false].map(enabled => ({ enabled })));
	});
}, 60_000);
