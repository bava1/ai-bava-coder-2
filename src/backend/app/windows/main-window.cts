import { BrowserWindow, nativeTheme, screen } from 'electron';
import { appPaths, appTitle } from '../bootstrap/app-paths.cjs';
import { restoreBounds, type WindowState } from './window-state.cjs';

export type WindowBounds = ReturnType<typeof restoreBounds>;

/** Creates the hardened main window at the restored position. */
export function createMainWindow(view: WindowState): { window: BrowserWindow; bounds: WindowBounds } {
  const primary = screen.getPrimaryDisplay().workArea;
  const bounds = restoreBounds(view.bounds, screen.getAllDisplays().map((display) => display.workArea), primary);
  const window = new BrowserWindow({
    title: appTitle,
    icon: appPaths.icon,
    ...bounds,
    minWidth: Math.min(720, bounds.width),
    minHeight: Math.min(540, bounds.height),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#15181e' : '#f4f6f9',
    autoHideMenuBar: true,
    webPreferences: {
      preload: appPaths.preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  return { window, bounds };
}
