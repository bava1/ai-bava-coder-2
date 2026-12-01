/** Mutable flags shared between the IPC context and the window lifecycle of one main window. */
export interface AppRuntimeState {
  choosingWorkspace: boolean;
  savingSettings: boolean;
  policyActivation: AbortController | undefined;
  closing: boolean;
  drained: boolean;
  openingFirstChat: boolean;
  libraryOpen: Promise<void> | undefined;
  confirmation: { id: string; finish: (confirmed: boolean) => void } | undefined;
  draftFlushed: ((saved: boolean) => void) | undefined;
}

export function createRuntimeState(): AppRuntimeState {
  return {
    choosingWorkspace: false,
    savingSettings: false,
    policyActivation: undefined,
    closing: false,
    drained: false,
    openingFirstChat: true,
    libraryOpen: undefined,
    confirmation: undefined,
    draftFlushed: undefined,
  };
}
