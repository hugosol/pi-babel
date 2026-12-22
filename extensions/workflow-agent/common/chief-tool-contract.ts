import type { ToolDeclaration } from "../../../framework/interface/tool";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type ChiefParameters = { [key: string]: JsonValue };

export type ChiefDefinitionsArguments = { kind: "bots" | "tasks" | "maps" | "zones"; id?: string };
export type ChiefDelegateArguments = {
	botId: string;
	zoneId?: string;
	input: string;
	materials: { id: string; zoneId: string; path: string }[];
	parameters?: ChiefParameters;
	managerTaskId?: string;
	output_rule?: { id: string }[];
};

type ChiefToolContract = Pick<ToolDeclaration<never>, "name" | "label" | "description" | "parameters">;

export const chiefToolContracts = {
	definitions: {
		name: "chief_definitions", label: "Chief definitions",
		description: "只读查询 Bot 能力目录、Task/Map 定义及已登记 zone。Map 按文件 ID 读取时包含输入 schema。",
		parameters: { type: "object", properties: {
			kind: { type: "string", enum: ["bots", "tasks", "maps", "zones"], description: "bots 查询能力；tasks/maps 核对实际目标；zones 查询执行位置。" },
			id: { type: "string", description: "Task ID 或包含 .json 的完整 Map 文件名；省略时列目录。" },
		}, required: ["kind"], additionalProperties: false },
	},
	readReport: {
		name: "chief_read_report", label: "Read chief report",
		description: "按报告 ID 读取完整已保存结果和结构化成果地址；读取不代表用户验收。",
		parameters: { type: "object", properties: {
			id: { type: "string", description: "已保存报告的身份。" },
		}, required: ["id"], additionalProperties: false },
	},
	delegate: {
		name: "chief_delegate", label: "Chief delegate",
		description: "按 Bot 委派 Task 或 Map，经原生预览与确认后启动；返回启动结果，不等待业务完成。",
		parameters: { type: "object", properties: {
			botId: { type: "string", description: "实际 Bot ID，不是 Task ID 或 Map 文件名。" },
			zoneId: { type: "string", description: "Task 的必填执行位置。Map 设置了默认发起 zone 时可以省略；显式值优先，不覆盖子图内部节点。" },
			input: { type: "string", description: "本次完整业务要求，吸收用户最新修正，不是固定 Task 职能。" },
			parameters: { type: "object", description: "Map 的具名参数；仅 native durable Map 接受，Task 型调用不得提供。Map 输入声明 parameters:\"json\" 时按输入 ID 放这里，不要放进 materials。按该输入的 schema 填必填字段；缺字段先向用户追问。", properties: {}, additionalProperties: true },
			materials: { type: "array", description: "本次真实文件材料；无材料时传空数组。Map 中声明 parameters:\"json\" 的输入是具名参数，不是材料。路径相对于显式材料 zone。", items: { type: "object", properties: {
				id: { type: "string", description: "唯一材料 ID。" }, zoneId: { type: "string", description: "材料所属登记 zone ID。" }, path: { type: "string", description: "该 zone 中的文件路径。" },
			}, required: ["id", "zoneId", "path"], additionalProperties: false } },
			managerTaskId: { type: "string", description: "Map 型调用的管理者 Task；Map 设置了默认管理者 Task 时可以省略。Task 型调用不使用。" },
			output_rule: { type: "array", description: "本次委派要求的文件 ID，不是 Bot 的文字输出摘要。Map 只能选取公开输出 ID；省略表示不要求文件。", items: { type: "object", properties: {
				id: { type: "string", description: "本次要求的输出 ID。" },
			}, required: ["id"], additionalProperties: false } },
		}, required: ["botId", "input", "materials"], additionalProperties: false },
	},
} as const satisfies Record<string, ChiefToolContract>;

export const chiefArgumentErrors = {
	definitions: "需要 kind=bots/tasks/maps/zones；仅 tasks/maps 可提供非空字符串 id，不接受额外字段。",
	readReport: "只接受非空字符串 id。",
	delegate: "需要非空 botId、input 与 materials:[{id,zoneId,path}]。Task 必须提供 zoneId；Map 仅在已设置相应默认值时可省略 zoneId 或 managerTaskId。可选 parameters 对象（仅 native durable Map；parameters:\"json\" 的 Map 输入放这里）和 output_rule:[{id}]。不得提供身份、预览 ID、批准字段或额外参数。",
};

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

export function isChiefDefinitionsArguments(params: unknown): params is ChiefDefinitionsArguments {
	if (!record(params) || Object.keys(params).some(key => key !== "kind" && key !== "id")) return false;
	const { kind } = params;
	return (kind === "bots" || kind === "tasks" || kind === "maps" || kind === "zones")
		&& (!("id" in params) || ((kind === "tasks" || kind === "maps") && text(params.id)));
}

export function isChiefReadReportArguments(params: unknown): params is { id: string } {
	return record(params) && Object.keys(params).every(key => key === "id") && text(params.id);
}

const delegateKeys = ["botId", "zoneId", "input", "parameters", "materials", "managerTaskId", "output_rule"];
const materialKeys = ["id", "zoneId", "path"];

export function isChiefDelegateArguments(params: unknown): params is ChiefDelegateArguments {
	return record(params) && Object.keys(params).every(key => delegateKeys.includes(key))
		&& text(params.botId) && text(params.input) && Array.isArray(params.materials)
		&& (!("zoneId" in params) || text(params.zoneId))
		&& params.materials.every(material => record(material) && Object.keys(material).every(key => materialKeys.includes(key))
			&& text(material.id) && text(material.zoneId) && text(material.path))
		&& (!("parameters" in params) || record(params.parameters))
		&& (!("managerTaskId" in params) || text(params.managerTaskId))
		&& (!("output_rule" in params) || (Array.isArray(params.output_rule)
			&& params.output_rule.every(rule => record(rule) && Object.keys(rule).length === 1 && text(rule.id))));
}
