import { EN } from "@/lib/i18n";

// Editor-plugin-only strings. Kept out of i18n.ts so a full webui build does not
// carry the plugin UI's text when the plugin modules are aliased away.
Object.assign(EN, {
	"附加上下文": "Context",
	"选中的代码": "Selected code",
	"代码批注": "Code comment",
	"说明": "Instruction",
	"终端输出": "Terminal output",
	"终端选中内容": "Terminal selection",
	"工作目录": "Working directory",
	"最后命令": "Last command",
	"移除上下文": "Remove context",
	"为 NanoPi 添加批注": "Add a comment for NanoPi",
	"输入代码批注…": "Add a comment…",
	"选择终端": "Select terminal",
	"请在发送前从列表选择终端": "Choose a terminal from the list before sending",
	"没有可用的终端": "No terminals available",
	"未找到可用的终端": "No open terminal to mention",
	"在编辑器中查看": "Open in editor",
});
