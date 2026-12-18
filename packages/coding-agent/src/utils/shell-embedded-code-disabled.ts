// Stand-in for shell embedded-code detection when the component is disabled.
export const EMBEDDED_CODE_ENABLED = false;

export interface ShellSegment {
	text: string;
	embedded: boolean;
	language?: string;
}

export interface SplitShellCommandOptions {
	languageFromPath?: (path: string) => string | undefined;
}

export function splitShellCommand(command: string, _options: SplitShellCommandOptions = {}): ShellSegment[] {
	return [{ text: command, embedded: false }];
}
