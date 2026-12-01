import { app, dialog } from 'electron';
import { appTitle, appUserModelId } from './bootstrap/app-paths.cjs';
import { openWindow } from './bootstrap/open-window.cjs';

app.setAppUserModelId(appUserModelId);

if (app.requestSingleInstanceLock()) {
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(openWindow).catch((error: unknown) => {
    console.error(`Failed to open ${appTitle}:`, error);
    dialog.showErrorBox(appTitle, 'The application window could not be opened.');
    app.exit(1);
  });
} else {
  app.quit();
}
