import { expect, test } from "bun:test";
import { PSTACK_MODE } from "../../extensions/pstack/definition";
import { defineExtension, defineImplementation } from "../../framework/interface";
import type { PromptDeclaration } from "../../framework/interface/prompt";
import { DEFAULT_OWNER_KEY, portDouble } from "./support/harness-port-double";

const owner = { kind: "owner", key: DEFAULT_OWNER_KEY } as const;
const first = { tag: "initial", strategy: "first-enabled-run", content: "INITIAL", condition: "match" } as const;
const repeat = { tag: "repeat", strategy: "every-enabled-run", content: "REPEAT", condition: "match" } as const;

function bind(id: string, prompts: readonly PromptDeclaration[], promptConditions: Record<string, (input: string) => boolean>) {
	const port = portDouble();
	const definition = defineExtension({
		id, displayName: id, prompts,
		commands: [{ type: "toggle", name: id, state: "enabled" }],
	});
	const factory = defineImplementation({ create: () => ({}), promptConditions });
	expect(port.bind(definition, { factory }).bound).toBe(true);
	return {
		toggle: () => port.run(id),
		diagnostics: port.diagnostics,
		async run(input?: string, contributionIdentities: string[] = []) {
			return (await port.initiateRun(owner, { input, contributionIdentities })).contribution;
		},
	};
}

test("P1/P2/P3: independent predicates see only this run's exact text, including a merged batch", async () => {
	const batch = "  one\ntwo  ";
	const exact = bind("exact", [repeat], { match: input => input === batch });
	const other = bind("other", [{ ...repeat, content: "OTHER" }], { match: input => !/two/.test(input) });
	exact.toggle();
	other.toggle();
	for (const input of [batch, "one", batch]) {
		const messages = [await exact.run(input, ["exact:repeat"]), await other.run(input)];
		expect(messages.map(message => message?.content)).toEqual(input === batch ? ["REPEAT", undefined] : [undefined, "OTHER"]);
	}
	expect(await other.run()).toBeUndefined();
	expect(await other.run("")).toBeUndefined();
});

test("P4/P6/P9: disabled, missing-input and spent runs skip the condition; rewinding restores the opportunity", async () => {
	const seen: string[] = [];
	const extension = bind("once", [first], { match: input => { seen.push(input); return input === "yes"; } });
	expect(await extension.run("yes")).toBeUndefined();
	extension.toggle();
	expect(await extension.run()).toBeUndefined();
	expect(await extension.run("no")).toBeUndefined();
	expect(await extension.run("yes")).toEqual({ identity: "once:initial", content: "INITIAL", display: false, attribution: "agent" });
	expect(await extension.run("yes", ["once:initial"])).toBeUndefined();
	expect(await extension.run("yes", ["elsewhere:initial"])).toMatchObject({ identity: "once:initial" });
	expect(seen).toEqual(["no", "yes", "yes"]);
});

test("P5: a matching first slot wins, but a miss allows a repeat without spending the first slot", async () => {
	const extension = bind("mixed", [{ ...repeat, condition: "always" }, first], {
		always: () => true, match: input => input === "both",
	});
	extension.toggle();
	expect((await extension.run("repeat only"))?.content).toBe("REPEAT");
	expect((await extension.run("both", ["mixed:repeat"]))?.content).toBe("INITIAL");
	expect((await extension.run("both", ["mixed:initial"]))?.content).toBe("REPEAT");
});

test("P10/P11: only a thrown condition reports a redacted failure; other prompts and later first hits survive", async () => {
	const secret = "private-input-742";
	const failing = bind("fragile", [first], { match(input) {
		if (input === secret) throw new Error(`${input} ${first.content}`);
		return input === "retry";
	} });
	const other = bind("healthy", [repeat], { match: () => true });
	failing.toggle();
	other.toggle();
	expect(await failing.run("miss")).toBeUndefined();
	expect(failing.diagnostics).toEqual([]);
	expect(await failing.run(secret)).toBeUndefined();
	expect((await other.run(secret))?.identity).toBe("healthy:repeat");
	expect(failing.diagnostics).toHaveLength(1);
	const [message] = failing.diagnostics;
	expect(message).toContain("fragile");
	expect(message).toContain("initial");
	expect(message).toMatch(/prompt condition/i);
	expect(message).not.toContain(secret);
	expect(message).not.toContain(first.content);
	expect((await failing.run("retry"))?.identity).toBe("fragile:initial");
});

test("P5/P10: a failed first condition permits a repeat, and a first hit skips the failing repeat", async () => {
	const extension = bind("fallback", [first, { ...repeat, condition: "later" }], {
		match(input) {
			if (input === "fail") throw new Error(input);
			return true;
		},
		later(input) {
			if (input === "first") throw new Error(input);
			return true;
		},
	});
	extension.toggle();
	expect((await extension.run("fail"))?.content).toBe("REPEAT");
	expect((await extension.run("first"))?.content).toBe("INITIAL");
	expect(extension.diagnostics).toHaveLength(1);
});

test("a missing predicate cannot make a conditional slot unconditional", () => {
	const port = portDouble();
	const definition = defineExtension({ id: "missing", displayName: "Missing", prompts: [first] });
	expect(port.bind(definition).bound).toBe(false);
	expect(port.diagnostics[0]).toContain("match");
});

test("P12: pstack retains hidden agent guidance, toggle state and the branch's reminder without input conditions", async () => {
	const port = portDouble();
	const owner = { kind: "owner", key: "main:conditional-pstack" } as const;
	expect(port.bind(PSTACK_MODE).bound).toBe(true);
	port.run("poteto-mode", { owner });
	const { contribution } = await port.initiateRun(owner);
	expect(contribution).toMatchObject({ identity: "poteto-mode:engineering", display: false, attribution: "agent" });
	const restored = { contributionIdentities: ["poteto-mode:engineering"] };
	port.run("poteto-mode", { owner });
	expect((await port.initiateRun(owner, restored)).contribution).toBeUndefined();
	port.run("poteto-mode", { owner });
	expect((await port.initiateRun(owner, restored)).contribution).toMatchObject({
		identity: "poteto-mode:reminder", display: false, attribution: "agent",
	});
});
