import { defineExtension, defineImplementation } from "../../framework/interface";
import type { ActionDelivery } from "../../framework/interface/command";
import { cacheCommand } from "../../rust-suite/cache";
import { routing, shouldRoute, workflow } from "./shared-logic/prompts";

export const RUST_MODE = defineExtension({
	id: "rust-mode",
	displayName: "Rust mode",
	commands: [
		{ type: "toggle", name: "rust-mode", state: "enabled", description: "Toggle automatic Rust guidance for this session" },
		{ type: "free", name: "skill-index", description: "Find Rust skills by topic, code or keyword" },
		{ type: "free", name: "guideline", description: "Look up Rust coding guidelines or a Clippy lint" },
		{ type: "free", name: "docs", description: "Look up Rust API documentation for a crate and optional item" },
		{ type: "free", name: "crate-info", description: "Look up a crate's version, features and changes" },
		{ type: "free", name: "rust-features", description: "Read release notes for a Rust version" },
		{ type: "free", name: "rust-review", description: "Review Rust code with Clippy" },
		{ type: "free", name: "unsafe-check", description: "Check an unsafe Rust file against safety rules" },
		{ type: "free", name: "unsafe-review", description: "Review unsafe Rust and FFI contracts interactively" },
		{ type: "free", name: "audit", description: "Run a security, safety, concurrency or full Rust audit" },
		{ type: "free", name: "meta-parallel", description: "Analyze a Rust question in parallel across language, design and domain" },
		{ type: "free", name: "sync-crate-skills", description: "Generate project skills for Cargo dependencies or local source" },
		{ type: "free", name: "update-crate-skill", description: "Regenerate one project crate skill" },
		{ type: "free", name: "fix-skill-docs", description: "Check and repair missing crate skill references" },
		{ type: "free", name: "clean-crate-skills", description: "Remove selected generated project skills after confirmation" },
		{ type: "free", name: "cache-status", description: "Inspect the local Rust documentation cache" },
		{ type: "free", name: "cache-clean", description: "Clear expired, selected or all cached Rust documentation" },
	],
	prompts: [{ tag: "router", strategy: "every-enabled-run", condition: "rust", content: routing }],
	marker: { text: "◈ Rust mode" },
});

const auditModes = ["security", "safety", "concurrency", "full"];

export const rustImplementation = defineImplementation({
	create: () => undefined,
	promptConditions: { rust: shouldRoute },
	commands: {
		"skill-index": (_, { args }) => workflow("skill-index", args),
		guideline: (_, { args }) => workflow("guideline", args),
		docs: (_, { args }) => workflow("docs", args),
		"crate-info": (_, { args }) => workflow("crate-info", args),
		"rust-features": (_, { args }) => workflow("rust-features", args),
		"rust-review": (_, { args }) => workflow("rust-review", args),
		"unsafe-check": (_, { args }) => workflow("unsafe-check", args),
		"unsafe-review": (_, { args }) => workflow("unsafe-review", args),
		audit(_, { args, feedback }: ActionDelivery) {
			const mode = args.trim() || "security";
			if (!auditModes.includes(mode)) {
				feedback.notify("error", `Usage: /audit [${auditModes.join("|")}]`);
				return;
			}
			return workflow("audit", mode);
		},
		"meta-parallel": (_, { args }) => workflow("meta-parallel", args),
		"sync-crate-skills": (_, { args }) => workflow("sync-crate-skills", args),
		"update-crate-skill": (_, { args }) => workflow("update-crate-skill", args),
		"fix-skill-docs": (_, { args }) => workflow("fix-skill-docs", args),
		"clean-crate-skills": (_, { args }) => workflow("clean-crate-skills", args),
		"cache-status": (_, delivery) => localCache("cache-status", delivery),
		"cache-clean": (_, delivery) => localCache("cache-clean", delivery),
	},
});

async function localCache(name: "cache-status" | "cache-clean", { args, feedback }: ActionDelivery) {
	feedback.notify("info", await cacheCommand(name, args));
}
