import { defineExtension, defineImplementation } from "../../../framework/interface";
import { chiefToolContracts } from "../../workflow-agent/common/chief-tool-contract";
import { execute, type Invoke, WORKFLOW_EXTENSION_IDS } from "./tools";

export function chiefTools(invoke: Invoke) {
	return {
		definition: defineExtension({ id: WORKFLOW_EXTENSION_IDS[0], displayName: "Durable workflow chief", prompts: [{
			tag: "role", strategy: "first-enabled-run", content: [
				"You are the workflow chief. Use chief_definitions to look up available Bots, their actual Task or Map definitions, and registered Docks when needed. Do not query or delegate when the operator only asks you to wait or be ready.",
				"When the operator requests delegation, use chief_delegate with the Bot ID, current business input, and materials. Task Bots require dockId and do not accept managerTaskId. For Map Bots, supply dockId and managerTaskId unless the Map defines the corresponding defaults. Read the Map definition by file ID. Use public input names. Put text inputs in parameters as strings, including empty text when requested. Never pass structured values. Put file inputs in materials. A manager can bind a missing input to a file before dispatching nodes that need it. Only real file inputs go in materials; pass an empty array when there are none. output_rule selects required files by ID; for Maps these must be public outputs. Conversation consent is not a substitute for the tool's operator approval.",
				"Present the startup receipt. It is not a completed result. Do not wait for the work, retry an uncertain launch automatically, or bypass a refusal; verify current facts before any new delegation.",
				"A directly delegated Task delivers its successful result once using approve_and_report. A Chief report input contains a received Task report. A Workflow result input contains a finished Map result with output paths. Present the facts and limitations without claiming that receipt means reading or acceptance. For an explicit operator request to view a saved report, use chief_read_report. Do not scan for reports, replay them, or delegate more work merely because a result arrived.",
			].join("\n"),
		}] }),
		implementation: defineImplementation<Invoke>({ create: () => invoke, tools: [{
			...chiefToolContracts.definitions, execute: (state, args, delivery) => execute(state, "chief_definitions", args, delivery),
		}, {
			...chiefToolContracts.delegate, execute: (state, args, delivery) => execute(state, "chief_delegate", args, delivery),
		}, {
			...chiefToolContracts.readReport, execute: (state, args, delivery) => execute(state, "chief_read_report", args, delivery),
		}] }),
	};
}
