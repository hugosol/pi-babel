import { defineImplementation } from "../../../../framework/interface";
import { WorkflowRequests } from "../../common/requests";
import { waitForRole } from "../../common/role-readiness";
import { NodeReports } from "./report";
import { NODE_TOOLS } from "./tools";

interface NodeState {
	readonly requests: WorkflowRequests;
	readonly operations: NodeReports;
}

export const NODE_IMPLEMENTATION = defineImplementation<NodeState>({
	create: context => {
		const requests = new WorkflowRequests(context);
		return { requests, operations: new NodeReports(requests) };
	},
	initialize: (state, delivery) => state.requests.enter(delivery.nativeScope, delivery.session.sessionId, delivery.signal),
	inputReadiness: { stage: "role", wait: (state, delivery) => waitForRole(state.requests, "node", delivery) },
	tools: NODE_TOOLS,
});
