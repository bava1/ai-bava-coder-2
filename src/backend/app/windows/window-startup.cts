import type { BrowserWindow, Event } from 'electron';

export async function loadInitialPage(window: BrowserWindow, url: string): Promise<void> {
  const contents = window.webContents;
  let closeEvent: Event | undefined;
  let mainFrameFailed = false;
  const onClose = (event: Event): void => { closeEvent = event; };
  const onLoadFailure = (
    _event: Event, code: number, _description: string, _url: string, isMainFrame: boolean,
  ): void => {
    if (isMainFrame && code !== -3) mainFrameFailed = true; // -3 is ERR_ABORTED.
  };

  window.on('close', onClose);
  contents.on('did-fail-load', onLoadFailure);
  try {
    await window.loadURL(url);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // Electron can reject with ERR_FAILED before the closing window is destroyed.
    if (closeEvent && !closeEvent.defaultPrevented && !mainFrameFailed &&
        (code === 'ERR_FAILED' || code === 'ERR_ABORTED')) {
      return;
    }
    throw error;
  } finally {
    window.removeListener('close', onClose);
    contents.removeListener('did-fail-load', onLoadFailure);
  }
}
