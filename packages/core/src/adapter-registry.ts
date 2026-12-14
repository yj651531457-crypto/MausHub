import { MausHubError, type AgentAdapter } from '@maushub/contracts';

export interface ResolvedModel {
  platformId: string;
  modelId: string;
  adapter: AgentAdapter;
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();
  private readonly modelToPlatform = new Map<string, string>();

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.id, adapter);
    const caps = adapter.capabilities();
    for (const modelId of caps.models) {
      this.modelToPlatform.set(modelId, adapter.id);
    }
  }

  getAdapter(platformId: string): AgentAdapter | undefined {
    return this.adapters.get(platformId);
  }

  listAdapters(): AgentAdapter[] {
    return [...this.adapters.values()];
  }

  listModelsForPlatform(platformId: string): string[] {
    const adapter = this.adapters.get(platformId);
    return adapter ? [...adapter.capabilities().models] : [];
  }

  resolveModel(modelId: string, expectedPlatformId?: string): ResolvedModel {
    const platformId = this.modelToPlatform.get(modelId);
    if (!platformId) {
      throw new MausHubError({
        category: 'MODEL_UNAVAILABLE',
        component: 'AdapterRegistry',
        message: `Model "${modelId}" is not registered on any MausHub adapter.`,
        retryable: false,
        details: { modelId, expectedPlatformId },
      });
    }

    if (expectedPlatformId && platformId !== expectedPlatformId) {
      throw new MausHubError({
        category: 'MODEL_UNAVAILABLE',
        component: 'AdapterRegistry',
        message: `Model "${modelId}" belongs to platform "${platformId}", not "${expectedPlatformId}".`,
        retryable: false,
        details: { modelId, platformId, expectedPlatformId },
      });
    }

    const adapter = this.adapters.get(platformId);
    if (!adapter) {
      throw new MausHubError({
        category: 'MODEL_UNAVAILABLE',
        component: 'AdapterRegistry',
        message: `Adapter "${platformId}" is unavailable.`,
        retryable: false,
      });
    }

    return { platformId, modelId, adapter };
  }
}
