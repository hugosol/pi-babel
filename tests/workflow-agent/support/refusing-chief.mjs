// Controlled external chief for the real backend's notification-failure cases.
// The backend owns delegation, authentication, the report journal and notification.
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const { agentId, runId, database, conversationId = 1 } = JSON.parse((await input.next()).value);
const send = frame => process.stdout.write(JSON.stringify({ agentId, runId, ...frame }) + "\n");
writeFileSync(database, "isolated chief");
send({ type: "ready", conversationId, pid: process.pid });
for await (const line of input) {
	const frame = JSON.parse(line);
	const { type, commandId, requestId } = frame;
	if (type === "input") {
		send({ type: "inputAccepted", commandId, submissionId: commandId });
		send({ type: "operation", operationId: requestId, conversationId, operation: JSON.parse(frame.text) });
		send({ type: "inputCompleted", requestId });
	} else if (type === "operationResult") {
		writeFileSync("operation.tmp", JSON.stringify(frame));
		renameSync("operation.tmp", "operation.json");
	} else if (type === "nativeChiefReport") {
		appendFileSync("notifications.jsonl", JSON.stringify(frame.reportId) + "\n");
		send({ type: "nativeChiefReportResult", commandId, ok: false, error: { code: "native-chief-report-refused", message: "refused" } });
	} else if (type !== "resume") throw new Error("Unexpected command: " + type);
}
