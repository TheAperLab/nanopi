/**
 * Stand-in for `openai-codex-images.ts` in a build whose API set leaves
 * openai-codex-images out (buildconfig.json `apiSets`).
 *
 * The images registration imports the module type and lazily imports its
 * `generateImages`, so a runtime filter would keep both in the graph. The build
 * aliases the implementation module to this file at resolve time
 * (scripts/build-apis.mjs). Export names match the real module; only the body
 * differs.
 */

import type {
	AssistantImages,
	ImageApi,
	ImageModel,
	ImagesContext,
	ImagesFunction,
	ImagesOptions,
} from "../../types.ts";

export const generateImages: ImagesFunction<ImagesOptions> = async (
	_model: ImageModel<ImageApi>,
	_context: ImagesContext,
	_options?: ImagesOptions,
): Promise<AssistantImages> => {
	throw new Error("openai-codex-images is not included in this build (buildconfig.json apiSets)");
};
