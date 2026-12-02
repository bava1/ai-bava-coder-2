import type { ExplorerService } from '../../core/adapter.mjs';
import type { FeatureModule } from '../../core/module-contract.mjs';
import type { WorkspaceState } from '../../../shared/contracts/desktop-api.cjs';
import { createChevronIcon, createFileIcon, createFolderIcon, isMutedEntry } from '../../ui/file-icons.mjs';

export function setupProjectExplorer(
  service: ExplorerService,
  copyText?: (text: string) => Promise<void>,
): {
  update: (state: WorkspaceState) => void;
  dispose: () => void;
} {
  const tree = document.querySelector<HTMLElement>('#project-tree')!;
  const scroller = tree.closest<HTMLElement>('.workspace-content')!;
  const refresh = document.querySelector<HTMLButtonElement>('#refresh-project-files')!;
  const collapse = document.querySelector<HTMLButtonElement>('#collapse-project-files');
  const preview = document.querySelector<HTMLDialogElement>('#project-preview')!;
  const closePreview = document.querySelector('#close-project-preview');
  const title = document.querySelector<HTMLElement>('#project-preview-title')!;
  const contents = document.querySelector<HTMLElement>('#project-preview-content')!;
  const next = document.querySelector<HTMLButtonElement>('#project-preview-next')!;
  const versions = new WeakMap<HTMLElement, object>();
  let root: string | null = null;
  let revision = 0;
  let selected: { path: string; start: number } | undefined;
  let activeRow: HTMLElement | null = null;

  async function showFile(path: string, start = 1, update = false): Promise<void> {
    const request = { path, start };
    selected = request;
    tree.querySelector('[aria-current="true"]')?.removeAttribute('aria-current');
    for (const button of tree.querySelectorAll<HTMLButtonElement>('.project-file')) {
      if (button.dataset.path === path) button.setAttribute('aria-current', 'true');
    }
    const generation = revision;
    title.textContent = path;
    if (!update) {
      contents.textContent = 'Loading…';
      next.hidden = true;
      if (!preview.open) preview.showModal();
    }
    try {
      const file = await service.previewProjectFile(path, start);
      if (selected !== request || revision !== generation || !preview.open) return;
      const scroll = contents.scrollTop;
      contents.textContent = file.lines.map(({ line, text, truncated }) =>
        String(line).padStart(5) + ' │ ' + text + (truncated ? ' …' : '')).join('\n');
      next.hidden = file.nextLine === null;
      next.onclick = () => { if (file.nextLine !== null) void showFile(path, file.nextLine); };
      if (update) contents.scrollTop = scroll;
    } catch {
      if (selected === request && revision === generation && preview.open) {
        contents.textContent = 'File preview is unavailable. It may have been removed or is unsupported.';
        next.hidden = true;
      }
    }
  }

  function attachMenu(node: HTMLElement, path: string, directory: boolean, open: () => void): void {
    node.addEventListener('contextmenu', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!root) return;
      const generation = revision;
      try {
        const action = await service.showContextMenu({ kind: 'project', workspace: root, path, directory });
        if (generation !== revision || !node.isConnected) return;
        if (action === 'open') open();
        if (action === 'refresh') refreshTree();
      } catch { /* A detached Workspace has no available actions. */ }
    });
  }

  async function showDirectory(path: string, node: HTMLElement, generation: number, refreshPaths?: string[] | true): Promise<void> {
    const token = {};
    versions.set(node, token);
    if (!node.hasChildNodes()) node.textContent = 'Loading…';
    try {
      const page = await service.listProjectFiles(path);
      if (generation !== revision || versions.get(node) !== token || !node.isConnected) return;
      const scroll = scroller.scrollTop;
      const prior = new Map([...node.children].map((child) => [(child as HTMLElement).dataset.path, child as HTMLElement]));
      const ordered = [...page.entries].sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') ||
        a.path.localeCompare(b.path));
      const retained = new Set<HTMLElement>();
      let cursor = node.firstChild;
      for (const entry of ordered) {
        const name = entry.path.split('/').at(-1) ?? entry.path;
        let element = prior.get(entry.path);
        if (entry.type === 'directory') {
          const folder = element instanceof HTMLDetailsElement ? element : document.createElement('details');
          if (folder !== element) {
            const label = document.createElement('summary');
            const chevron = document.createElement('span');
            const folderIcon = document.createElement('span');
            const text = document.createElement('span');
            const children = document.createElement('div');
            label.className = 'tree-row tree-folder' + (isMutedEntry(name) ? ' tree-entry--muted' : '');
            label.title = entry.path;
            chevron.className = 'tree-chevron';
            chevron.append(createChevronIcon());
            folderIcon.className = 'tree-icon';
            folderIcon.append(createFolderIcon());
            text.className = 'tree-label';
            text.textContent = name;
            label.append(chevron, folderIcon, text);
            children.className = 'tree-children';
            folder.append(label, children);
            folder.ontoggle = () => {
              if (folder.open && !children.hasChildNodes()) void showDirectory(entry.path, children, generation);
            };
            attachMenu(label, entry.path, true, () => { folder.open = true; });
          }
          element = folder;
        } else {
          const button = element instanceof HTMLButtonElement ? element : document.createElement('button');
          if (button !== element) {
            const spacer = document.createElement('span');
            const fileIcon = document.createElement('span');
            const text = document.createElement('span');
            button.type = 'button';
            button.className = 'project-file tree-row' + (isMutedEntry(name) ? ' tree-entry--muted' : '');
            button.title = entry.path;
            spacer.className = 'tree-indent-spacer';
            fileIcon.className = 'tree-icon';
            fileIcon.append(createFileIcon(entry.path));
            text.className = 'tree-label';
            text.textContent = name;
            button.append(spacer, fileIcon, text);
            button.onclick = () => void showFile(entry.path);
            attachMenu(button, entry.path, false, () => void showFile(entry.path));
          }
          if (selected?.path === entry.path) button.setAttribute('aria-current', 'true');
          element = button;
        }
        element.dataset.path = entry.path;
        retained.add(element);
        if (cursor !== element) node.insertBefore(element, cursor);
        cursor = element.nextSibling;
        if (element instanceof HTMLDetailsElement && element.open &&
            (refreshPaths === true || refreshPaths?.some((changed) => changed.startsWith(entry.path + '/')))) {
          void showDirectory(entry.path, element.lastElementChild as HTMLElement, generation, refreshPaths);
        }
      }
      for (const child of [...node.childNodes]) {
        if (!(child instanceof HTMLElement) || !retained.has(child)) child.remove();
      }
      if (page.truncated || !ordered.length) {
        const tip = document.createElement('p');
        tip.textContent = ordered.length ? 'Showing up to 40 entries.' : 'No visible entries.';
        node.append(tip);
      }
      scroller.scrollTop = scroll;
    } catch {
      if (generation === revision && versions.get(node) === token) node.textContent = 'Could not open this folder.';
    }
  }

  function renderEmptyState(): void {
    const empty = document.createElement('p');
    empty.className = 'explorer-empty';
    empty.textContent = 'Open a folder to browse files.';
    tree.replaceChildren(empty);
  }

  function refreshTree(paths?: string[]): void {
    if (!root) {
      renderEmptyState();
      return;
    }
    void showDirectory('.', tree, revision, paths ?? true);
    if (preview.open && selected && (!paths || paths.includes(selected.path))) {
      void showFile(selected.path, selected.start, true);
    }
  }
  const onClosePreview = () => preview.close();
  closePreview?.addEventListener('click', onClosePreview);
  refresh.onclick = () => refreshTree();
  if (collapse) {
    collapse.onclick = () => {
      for (const folder of tree.querySelectorAll<HTMLDetailsElement>('details[open]')) {
        folder.open = false;
      }
    };
  }
  const onTreeActivate = (event: Event) => {
    const row = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('.tree-row') : null;
    if (row) activeRow = row;
  };
  const onTreeKeyDown = (event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'c') return;
    const selection = window.getSelection()?.toString();
    if (selection) {
      if (copyText) {
        event.preventDefault();
        void copyText(selection);
      }
      return;
    }
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>('.tree-row') : null;
    const row = (focused && tree.contains(focused) ? focused : null) ?? (activeRow?.isConnected ? activeRow : null);
    const path = row?.dataset.path ?? row?.parentElement?.dataset.path ?? selected?.path;
    if (!path || !copyText) return;
    event.preventDefault();
    const value = event.shiftKey ? path : (path.split('/').at(-1) ?? path);
    void copyText(value).then(() => {
      if (!row?.isConnected) return;
      row.classList.add('tree-row--copied');
      window.setTimeout(() => row.classList.remove('tree-row--copied'), 350);
    }, () => undefined);
  };
  tree.addEventListener('click', onTreeActivate);
  tree.addEventListener('focusin', onTreeActivate);
  tree.addEventListener('contextmenu', onTreeActivate);
  tree.addEventListener('keydown', onTreeKeyDown);
  const stopFilesListener = service.onFilesChanged(({ workspace, paths }) => {
    if (workspace === root) refreshTree(paths);
  });

  return {
    update(state) {
      const path = state.status === 'ready' ? state.path : null;
      if (path === root) return;
      root = path;
      revision++;
      selected = undefined;
      if (preview.open) preview.close();
      tree.replaceChildren();
      refresh.hidden = !root;
      if (collapse) collapse.hidden = !root;
      refreshTree();
    },
    dispose() {
      stopFilesListener();
      tree.removeEventListener('click', onTreeActivate);
      tree.removeEventListener('focusin', onTreeActivate);
      tree.removeEventListener('contextmenu', onTreeActivate);
      tree.removeEventListener('keydown', onTreeKeyDown);
      closePreview?.removeEventListener('click', onClosePreview);
      refresh.onclick = null;
      if (collapse) collapse.onclick = null;
      tree.replaceChildren();
    },
  };
}

export function createExplorerModule(): FeatureModule {
  return {
    id: 'explorer',
    slot: 'left-panel',
    mount({ adapter, hub }) {
      const explorer = setupProjectExplorer(adapter.explorer, adapter.chat.copyChatText);
      const stopDesktop = hub.subscribe('desktop', (state) => explorer.update(state.workspace), true);
      return {
        dispose() {
          stopDesktop();
          explorer.dispose();
        },
      };
    },
  };
}
