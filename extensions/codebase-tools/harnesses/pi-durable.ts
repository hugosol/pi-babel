import type { DurableExtensionBinder } from "../../../adapters/pi-durable";
import { CODEBASE_TOOLS } from "../definition";
import { MANUAL_STARTUP_POLICY } from "./startup-modes";

export default function codebaseTools(deployment: DurableExtensionBinder) {
	return deployment.bind(CODEBASE_TOOLS, { startupPolicy: MANUAL_STARTUP_POLICY });
}
