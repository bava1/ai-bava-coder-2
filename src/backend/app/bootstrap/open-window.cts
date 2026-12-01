import { app, nativeTheme, safeStorage } from 'electron';
import { join } from 'node:path';
import { ProviderCatalogStore } from '../../providers/catalog/provider-catalog-store.cjs';
import { ProviderKeyStore } from '../../providers/keys/provider-key-store.cjs';
import { ProviderRegistryStore } from '../../providers/registry/provider-registry-store.cjs';
import { StateStore } from '../../storage/state-store.cjs';
import { registerAllIpc } from '../ipc/register-ipc.cjs';
import { checkProvidersOnStartup } from '../ipc/handlers/provider-sync.cjs';
import { registerEditMenu } from '../menus/desktop-menus.cjs';
import { registerAppProtocol } from '../protocol/app-protocol.cjs';
import { createMainWindow } from '../windows/main-window.cjs';
import { loadInitialPage } from '../windows/window-startup.cjs';
import { WindowState } from '../windows/window-state.cjs';
import { appPaths, pageUrl } from './app-paths.cjs';
import { createRuntimeState } from './runtime-state.cjs';
import { createAppServices } from './services.cjs';
import { bindWindowLifecycle } from './window-lifecycle.cjs';

/** Loads persisted stores, creates the main window and wires services, IPC and lifecycle. */
export async function openWindow(): Promise<void> {
  const dataDir = app.getPath('userData');
  const store = new StateStore(join(dataDir, 'desktop-state.json'));
  const credentials = new ProviderKeyStore(dataDir, safeStorage);
  const catalog = new ProviderCatalogStore(join(dataDir, 'provider-models.json'));
  const providerRegistry = new ProviderRegistryStore(join(dataDir, 'providers.json'));
  await Promise.all([store.load(), catalog.load(), providerRegistry.load()]);
  nativeTheme.themeSource = store.theme();
  const view = new WindowState(join(dataDir, 'window-state.json'));
  const { window, bounds } = createMainWindow(view);
  registerAppProtocol(appPaths.frontend, appPaths.shared);

  const state = createRuntimeState();
  const ctx = createAppServices(window, { store, credentials, catalog, providerRegistry, view }, state);
  bindWindowLifecycle(window, ctx, state);
  registerAllIpc(ctx);
  const approvalWindow = ctx.approvals.window;

  const focusMainWindow = () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    if (!approvalWindow.focusPending()) window.focus();
  };
  app.on('second-instance', focusMainWindow);
  window.once('closed', () => app.removeListener('second-instance', focusMainWindow));
  registerEditMenu(window, pageUrl);
  await loadInitialPage(window, pageUrl);
  if (!window.isDestroyed()) {
    if (view.maximized) window.maximize();
    view.bind(window, view.bounds && bounds);
    void checkProvidersOnStartup(ctx);
  }
}
