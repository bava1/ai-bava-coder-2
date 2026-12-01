import { OpenAiProvider, aiModelLabels, aiModels, normalizeApiKey as normalizeProviderApiKey, providers } from '../../index.cjs';
import { ChatError } from '../../contract/llm-provider.cjs';
import type { LlmToolCall } from '../../contract/llm-provider.cjs';

export const nvidiaEndpoint = providers.nvidia.endpoint;
export const nvidiaModels = [aiModels[0], aiModels[1]] as const;
export type NvidiaModel = (typeof nvidiaModels)[number];
export const nvidiaToolModel = nvidiaModels[1];
export const nvidiaVisionModel = nvidiaModels[1];
export const nvidiaModelLabels: Record<NvidiaModel, string> = {
  [nvidiaModels[0]]: aiModelLabels[nvidiaModels[0]] ?? nvidiaModels[0],
  [nvidiaModels[1]]: aiModelLabels[nvidiaModels[1]] ?? nvidiaModels[1],
};

export function selectNvidiaModel(chatModel: NvidiaModel, workspace: boolean): NvidiaModel {
  return workspace ? nvidiaToolModel : chatModel;
}

export function isNvidiaModel(value: unknown): value is NvidiaModel {
  return nvidiaModels.some((model) => model === value);
}

export function normalizeApiKey(value: string): string {
  return normalizeProviderApiKey(value, 'NVIDIA');
}

export class NvidiaProvider extends OpenAiProvider {
  override streamTools(params: Parameters<OpenAiProvider['streamTools']>[0]): AsyncGenerator<string, LlmToolCall[]> {
    if (!isNvidiaModel(params.model)) {
      return (async function* (): AsyncGenerator<string, LlmToolCall[]> {
        throw new ChatError('Select a supported NVIDIA model.');
      })();
    }
    return super.streamTools(params);
  }
}
