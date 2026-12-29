import type { ToolDeclaration } from "../../../framework/interface/tool";

export type ChiefParameters = Record<string, string>;

export type ChiefDefinitionsArguments = { kind: "behaviors" | "tasks" | "maps" | "docks"; id?: string };
export type ChiefDelegateArguments = {
	behaviorId: string;
	dockId?: string;
	input: string;
	materials: { id: string; dockId: string; path: string }[];
	parameters?: ChiefParameters;
	managerTaskId?: string;
	output_rule?: { id: string }[];
};

type ChiefToolContract = Pick<ToolDeclaration<never>, "name" | "label" | "description" | "parameters">;

export const chiefToolContracts = {
	definitions: {
		name: "chief_definitions", label: "Chief definitions",
		description: "只读查询 Behavior 能力目录、Task/Map 定义及已登记 Dock。Map 按文件 ID 读取时包含公开输入名、方式和必填标志。",
		parameters: { type: "object", properties: {
			kind: { type: "string", enum: ["behaviors", "tasks", "maps", "docks"], description: "behaviors 查询能力；tasks/maps 核对实际目标；docks 查询执行位置。" },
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
		description: "按 Behavior 委派 Task 或 Map，经原生预览与确认后启动；返回启动结果，不等待业务完成。",
		parameters: { type: "object", properties: {
			behaviorId: { type: "string", description: "实际 Behavior ID，不是 Task ID 或 Map 文件名。" },
			dockId: { type: "string", description: "Task 的必填执行位置。Map 设置了默认发起 Dock 时可以省略；显式值优先，不覆盖子图内部节点。" },
			input: { type: "string", description: "本次完整业务要求，吸收用户最新修正，不是固定 Task 职能。" },
			parameters: { type: "object", description: "仅 Map 接受。按公开输入名提供 text 输入，每项是字符串，空文本不同于省略。不要传入 JSON 对象。", properties: {}, additionalProperties: true },
			materials: { type: "array", description: "本次真实文件材料；无材料时传空数组。Map 的 file 输入使用公开形参名。路径相对于显式材料 Dock。", items: { type: "object", properties: {
				id: { type: "string", description: "唯一材料 ID。" }, dockId: { type: "string", description: "材料所属登记 Dock ID。" }, path: { type: "string", description: "该 Dock 中的文件路径。" },
			}, required: ["id", "dockId", "path"], additionalProperties: false } },
			managerTaskId: { type: "string", description: "Map 型调用的管理者 Task；Map 设置了默认管理者 Task 时可以省略。Task 型调用不使用。" },
			output_rule: { type: "array", description: "本次委派要求的文件 ID，不是 Behavior 的文字输出摘要。Map 只能选取公开输出 ID；省略表示不要求文件。", items: { type: "object", properties: {
				id: { type: "string", description: "本次要求的输出 ID。" },
			}, required: ["id"], additionalProperties: false } },
		}, required: ["behaviorId", "input", "materials"], additionalProperties: false },
	},
} as const satisfies Record<string, ChiefToolContract>;

export const chiefArgumentErrors = {
	definitions: "需要 kind=behaviors/tasks/maps/docks；仅 tasks/maps 可提供非空字符串 id，不接受额外字段。",
	readReport: "只接受非空字符串 id。",
	delegate: "需要非空 behaviorId、input 与 materials:[{id,dockId,path}]。Task 必须提供 dockId；Map 仅在已设置相应默认值时可省略 dockId 或 managerTaskId。可选 parameters 对象（仅 Map 的公开 text 输入，值为字符串）和 output_rule:[{id}]。不得提供身份、预览 ID、批准字段或额外参数。",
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
	return (kind === "behaviors" || kind === "tasks" || kind === "maps" || kind === "docks")
		&& (!("id" in params) || ((kind === "tasks" || kind === "maps") && text(params.id)));
}

export function isChiefReadReportArguments(params: unknown): params is { id: string } {
	return record(params) && Object.keys(params).every(key => key === "id") && text(params.id);
}

const delegateKeys = ["behaviorId", "dockId", "input", "parameters", "materials", "managerTaskId", "output_rule"];
const materialKeys = ["id", "dockId", "path"];

export function isChiefDelegateArguments(params: unknown): params is ChiefDelegateArguments {
	return record(params) && Object.keys(params).every(key => delegateKeys.includes(key))
		&& text(params.behaviorId) && text(params.input) && Array.isArray(params.materials)
		&& (!("dockId" in params) || text(params.dockId))
		&& params.materials.every(material => record(material) && Object.keys(material).every(key => materialKeys.includes(key))
			&& text(material.id) && text(material.dockId) && text(material.path))
		&& (!("parameters" in params) || (record(params.parameters) && Object.values(params.parameters).every(value => typeof value === "string")))
		&& (!("managerTaskId" in params) || text(params.managerTaskId))
		&& (!("output_rule" in params) || (Array.isArray(params.output_rule)
			&& params.output_rule.every(rule => record(rule) && Object.keys(rule).length === 1 && text(rule.id))));
}
