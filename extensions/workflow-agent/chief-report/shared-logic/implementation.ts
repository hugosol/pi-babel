import { defineImplementation } from "../../../../framework/interface";
import { WorkflowRequests } from "../../common/requests";
import { waitForRole } from "../../common/role-readiness";
import { CHIEF_REPORT_TOOL, CHIEF_RESEND_REPORT_TOOL } from "../../common/chief-report";

interface ReportState { readonly requests: WorkflowRequests; }

export const CHIEF_REPORT_IMPLEMENTATION = defineImplementation<ReportState>({
	create: context => ({ requests: new WorkflowRequests(context) }),
	initialize: (state, delivery) => state.requests.enter(delivery.nativeScope, delivery.session.sessionId, delivery.signal),
	inputReadiness: { stage: "role", wait: (state, delivery) => waitForRole(state.requests, "delegated", delivery) },
	tools: [CHIEF_REPORT_TOOL, CHIEF_RESEND_REPORT_TOOL],
});