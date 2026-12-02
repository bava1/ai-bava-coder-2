import { cpus, platform, release, totalmem } from 'node:os';
import type { DesktopState, ProviderHealth } from '../../../shared/contracts/desktop-api.cjs';
import type { ProviderId } from '../../../shared/types/provider.cjs';
import { maxBytes, maxRecords } from '../../agent/coding/coding-journal.cjs';
import type { CodingManager } from '../../agent/coding/coding-manager.cjs';
import { outputMax, testMaxProcesses, testMemoryMiB, testTimeoutMs } from '../../agent/coding/coding-process.cjs';
import { agentPresets, customRanges, executionLimits } from '../../agent/execution/execution-settings.cjs';
import { workspaceLimits } from '../../agent/execution/workspace-tools.cjs';
import type { ApprovalPolicyManager } from '../../agent/security/approval-policy.cjs';
import { providerPresets, selectWorkspaceModel } from '../../providers/index.cjs';
import type { ProviderCatalogStore } from '../../providers/catalog/provider-catalog-store.cjs';
import type { ProviderKeyStore } from '../../providers/keys/provider-key-store.cjs';
import type { ProviderRegistryStore } from '../../providers/registry/provider-registry-store.cjs';
import { desktopDefaults, type StateStore } from '../../storage/state-store.cjs';
import { chatRootIdentity } from '../ipc/handlers/chat-desktop.cjs';
import type { WindowState } from '../windows/window-state.cjs';
import { publicVersion } from './app-paths.cjs';

export interface SnapshotDeps {
  store: StateStore;
  credentials: ProviderKeyStore;
  catalog: ProviderCatalogStore;
  providerRegistry: ProviderRegistryStore;
  providerHealth: Map<ProviderId, ProviderHealth>;
  policy: ApprovalPolicyManager;
  view: WindowState;
  defaultMode: DesktopState['chat']['mode'];
  currentWorkspace(): string | null;
  coding(): CodingManager;
}

/** Builds the full DesktopState snapshot sent to the window. */
export function createSnapshot(deps: SnapshotDeps): () => Promise<DesktopState> {
  const { store, credentials, catalog, providerRegistry, providerHealth, policy, view, defaultMode } = deps;
  return async (): Promise<DesktopState> => {
    const providerList = providerRegistry.list();
    const providerIds = providerList.map((item) => item.id);
    const [desktop, providerKeys] = await Promise.all([store.snapshot(), credentials.statuses(providerList)]);
    if (desktop.workspace.status === 'ready' && !(await chatRootIdentity(desktop.workspace.path).catch(() => null))) {
      desktop.workspace = { ...desktop.workspace, status: 'unavailable' };
    }
    const chatState: DesktopState['chat'] = { ...store.chatSettings(), mode: defaultMode };
    const agent = store.agentSettings();
    const modelCatalog = catalog.entries(providerIds);
    const modelLabels = catalog.labels(providerIds);
    const workspaceModels = catalog.workspaceMap(providerIds);
    const connections = catalog.connections(providerIds);
    const healthRecord: Record<string, ProviderHealth> = Object.fromEntries(
      providerIds.map((id) => {
        const tracked = providerHealth.get(id);
        if (tracked) return [id, tracked];
        const keySaved = Boolean(providerKeys[id]?.saved);
        const conn = connections[id];
        if (!keySaved) return [id, { status: 'idle' } satisfies ProviderHealth];
        if (conn) return [id, { status: 'connected', checkedAt: conn.checkedAt } satisfies ProviderHealth];
        return [id, { status: 'idle' } satisfies ProviderHealth];
      }),
    );
    const resolvedWorkspaceModel = workspaceModels[chatState.model] ??
      selectWorkspaceModel(chatState.model, true, new Map([[chatState.model, catalog.resolve(chatState.model)]]));
    return {
      ...desktop,
      chat: chatState,
      models: modelCatalog.map((item) => item.id),
      modelCatalog,
      providers: providerRegistry.summaries(),
      nvidiaKey: providerKeys.nvidia!,
      providerKeys,
      providerConnections: connections,
      providerHealth: healthRecord,
      agent,
      approval: policy.status(deps.currentWorkspace()),
      panels: view.panels,
      serversRunning: deps.coding().hasRunningServers(),
      configuration: {
        version: publicVersion,
        presets: agentPresets,
        ranges: customRanges,
        defaults: desktopDefaults(),
        providerPresets,
        modelLabels,
        workspaceModel: resolvedWorkspaceModel,
        workspaceModels,
        fileKiB: workspaceLimits.fileBytes / 1024,
        workspaceReadKiB: agent.profile === 'unlimited' ? 0 : executionLimits(agent).readBytes / 1024,
        directoryEntries: workspaceLimits.results,
        testTimeoutSeconds: testTimeoutMs / 1000,
        testOutputKiB: outputMax / 1024,
        testMaxProcesses,
        testMemoryMiB,
        historySessions: maxRecords,
        historyMiB: maxBytes / 1024 ** 2,
        host: {
          os: `${platform()} ${release()}`,
          cpu: cpus()[0]?.model?.trim() || 'Unknown',
          ramGiB: Math.round((totalmem() / 1024 ** 3) * 10) / 10,
        },
      },
    };
  };
}
