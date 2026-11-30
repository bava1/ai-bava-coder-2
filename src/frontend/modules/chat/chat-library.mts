import type { AttachmentInfo, ChatAttachmentPreview, ChatLibrary, ChatLibraryAction,
  ChatSearchResult, ChatTarget } from '../../../shared/types/chat.cjs';
import type { ChatService } from '../../core/adapter.mjs';
import { closeMenu, showMenu } from '../../ui/popup-menu.mjs';
import { iconButton } from '../../ui/ui-controls.mjs';

type TargetAction<T = ChatLibraryAction> = T extends ChatTarget ? Omit<T, keyof ChatTarget> : never;

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const button = (label: string, text = label) => {
  const control = document.createElement('button');
  control.type = 'button';
  control.className = 'button button-quiet';
  control.textContent = text;
  control.title = label;
  control.setAttribute('aria-label', label);
  return control;
};

export function setupLibraryUi(desktop: Pick<ChatService, 'chatLibrary' | 'showContextMenu' | 'onAttachments'>, callbacks: {
  get(): ChatLibrary | undefined;
  apply(value: ChatLibrary, focus?: boolean): void;
  flush(): Promise<void>;
  notice(message: string): void;
  revealMessage(id: string): Promise<void>;
}) {
  const search = get<HTMLInputElement>('chat-search');
  const list = get('project-chats-list');
  const filesView = get<HTMLButtonElement>('view-files');
  const chatsView = get<HTMLButtonElement>('view-chats');
  const rename = get<HTMLDialogElement>('chat-rename-dialog');
  const renameValue = get<HTMLInputElement>('chat-rename-value');
  const preview = get<HTMLDialogElement>('attachment-preview-dialog');
  const partPicker = get<HTMLSelectElement>('attachment-preview-part');
  const usePart = get<HTMLButtonElement>('use-attachment-part');
  const draftAttachments = get('draft-attachments');
  let viewChatList = false;
  let matches: ChatSearchResult[] = [];
  let searchVersion = 0;
  let searchTimer: number | undefined;
  let presentedWorkspace: string | undefined;
  let previewVersion = 0;
  let selectedFile: { file: AttachmentInfo; target: ChatTarget; draft: boolean } | undefined;

  function target(): ChatTarget | undefined {
    const current = callbacks.get()?.current;
    return current && { chatId: current.id, workspaceId: current.workspaceId };
  }

  function showError(error: unknown): void {
    const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : 'Could not finish the chat action.';
    callbacks.notice(message);
  }

  async function run(action: TargetAction, options?: { chatId?: string; focus?: boolean; flush?: boolean }): Promise<void> {
    const scope = target();
    if (!scope) return;
    try {
      if (options?.flush) await callbacks.flush();
      const result = await desktop.chatLibrary({ ...scope, ...action, chatId: options?.chatId ?? scope.chatId } as ChatLibraryAction);
      if (typeof result === 'object' && 'current' in result && callbacks.get()?.workspaceId === scope.workspaceId) {
        callbacks.apply(result, options?.focus);
      } else if (result === true && (action.type === 'copy' || action.type === 'export')) {
        callbacks.notice(action.type === 'copy' ? 'Conversation copied.' : 'Chat exported.');
      }
    } catch (error) { showError(error); }
  }

  function showTabs(): void {
    closeMenu();
    filesView.setAttribute('aria-pressed', String(!viewChatList));
    chatsView.setAttribute('aria-pressed', String(viewChatList));
    get('project-files-panel').hidden = viewChatList;
    get('project-chats-panel').hidden = !viewChatList;
  }
  filesView.onclick = () => { viewChatList = false; showTabs(); };
  chatsView.onclick = () => { viewChatList = true; showTabs(); };
  get<HTMLButtonElement>('new-chat').onclick = () => {
    viewChatList = true;
    showTabs();
    void run({ type: 'new' }, { focus: true, flush: true });
  };

  const refreshSearch = async () => {
    const revision = ++searchVersion;
    const scope = target();
    if (!scope) return;
    if (!search.value.trim()) { matches = []; renderList(); return; }
    try {
      const result = await desktop.chatLibrary({ type: 'search', ...scope, text: search.value }) as ChatSearchResult[];
      if (revision === searchVersion && callbacks.get()?.workspaceId === scope.workspaceId) {
        matches = result;
        renderList();
      }
    } catch (error) { showError(error); }
  };
  search.oninput = () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void refreshSearch(), 150);
  };

  function showRename(chatId: string, title: string): void {
    rename.dataset.chatId = chatId;
    renameValue.value = title;
    rename.returnValue = '';
    rename.showModal();
    renameValue.select();
  }
  rename.onclose = () => {
    if (rename.returnValue === 'save') void run({ type: 'rename', text: renameValue.value }, { chatId: rename.dataset.chatId });
  };

  function renderList(): void {
    const library = callbacks.get();
    if (!library) return;
    if (list.querySelector('[aria-expanded="true"]')) closeMenu();
    list.replaceChildren();
    if (search.value.trim()) {
      if (!matches.length) list.textContent = 'No matching chats or messages.';
      for (const result of matches) {
        const item = button(result.title, result.title);
        if (result.messageId) {
          const snippet = document.createElement('small');
          snippet.textContent = result.excerpt;
          item.append(snippet);
        }
        item.onclick = async () => {
          await run({ type: 'select' }, { chatId: result.chatId, flush: true });
          if (result.messageId && callbacks.get()?.current.id === result.chatId) await callbacks.revealMessage(result.messageId);
        };
        list.append(item);
      }
      return;
    }
    for (const chat of library.chats) {
      const row = document.createElement('div');
      row.className = 'project-chat-row';
      const item = button(chat.title, chat.title);
      item.className = 'project-chat-label';
      item.setAttribute('aria-current', chat.id === library.current.id ? 'true' : 'false');
      item.onclick = () => void run({ type: 'select' }, { chatId: chat.id, focus: true, flush: true });
      const menu = iconButton('more', 'Actions for ' + chat.title);
      menu.classList.add('icon-small');
      menu.setAttribute('aria-haspopup', 'menu');
      menu.setAttribute('aria-expanded', 'false');
      menu.onclick = () => showMenu(menu, [
        { label: 'Rename', action: () => showRename(chat.id, chat.title) },
        { label: 'Delete', action: () => void run({ type: 'delete' }, { chatId: chat.id, flush: true }) },
      ], 'Chat row actions');
      row.append(item, menu);
      list.append(row);
    }
  }

  const copyClear = (value: string) => {
    if (value === 'copy') void run({ type: 'copy', format: 'markdown' });
    if (value === 'clear') void run({ type: 'clear' }, { focus: true, flush: true });
  };
  const chatMenu = get('chat-menu');
  chatMenu.onclick = () => {
    const current = callbacks.get()?.current;
    if (!current) return;
    showMenu(chatMenu, [
      { label: 'Copy Conversation', disabled: !current.turns.length, action: () => copyClear('copy') },
      { label: 'Export Chat', disabled: !current.turns.length, children: ([
        ['Markdown', 'markdown'], ['TXT', 'text'], ['JSON', 'json'],
      ] as const).map(([label, format]) => ({ label, action: () => void run({ type: 'export', format }) })) },
      { label: 'Clear Chat', disabled: !current.turns.length && !get<HTMLTextAreaElement>('message-input').value && !current.attachments.length,
        action: () => copyClear('clear') },
    ], 'Conversation actions');
  };
  const contextMenu = (event: MouseEvent) => {
    const current = callbacks.get()?.current;
    if (!current || (event.target instanceof Element && event.target.closest('.message,button,input,textarea'))) return;
    event.preventDefault();
    void desktop.showContextMenu({ kind: 'conversation', hasMessages: !!current.turns.length,
      canClear: Boolean(current.turns.length || get<HTMLTextAreaElement>('message-input').value || current.attachments.length) }).then((action) => {
      if (target()?.chatId !== current.id) return;
      if (action === 'copy-conversation') copyClear('copy');
      if (action === 'clear-chat') copyClear('clear');
    }, showError);
  };
  get('chat-header').addEventListener('contextmenu', contextMenu);
  get('messages').addEventListener('contextmenu', contextMenu);
  async function previewPart(part: number): Promise<void> {
    const selection = selectedFile;
    if (!selection) return;
    const revision = ++previewVersion;
    const container = get('attachment-preview-content');
    container.textContent = 'Loading…';
    try {
      const result = await desktop.chatLibrary({ type: 'attachment-preview', ...selection.target, id: selection.file.id, part }) as ChatAttachmentPreview;
      if (revision !== previewVersion || !preview.open) return;
      const image = /^image\/(png|jpeg|webp)$/.test(result.mime);
      const content = document.createElement(image ? 'img' : 'pre');
      if (content instanceof HTMLImageElement) {
        content.src = result.content;
        content.alt = selection.file.name;
        content.onerror = () => { container.textContent = 'Could not display this image.'; };
      } else content.textContent = result.content;
      container.replaceChildren(content);
    } catch (error) { if (revision === previewVersion) container.textContent = error instanceof Error ? error.message : 'Preview unavailable.'; }
  }

  function showAttachment(file: AttachmentInfo, draft: boolean): void {
    const scope = target();
    if (!scope) return;
    selectedFile = { file, draft, target: scope };
    get('attachment-preview-title').textContent = file.name;
    partPicker.replaceChildren(...Array.from({ length: file.parts }, (_, index) => new Option('Part ' + (index + 1) + ' of ' + file.parts, String(index))));
    partPicker.value = String(file.part);
    get('attachment-part-label').hidden = file.parts < 2;
    usePart.hidden = !draft || file.parts < 2;
    preview.showModal();
    void previewPart(file.part);
  }
  partPicker.onchange = () => void previewPart(Number(partPicker.value));
  usePart.onclick = () => {
    const selection = selectedFile;
    if (!selection || selection.target.chatId !== target()?.chatId) return;
    preview.close();
    void run({ type: 'attachment-part', id: selection.file.id, part: Number(partPicker.value) });
  };
  preview.onclose = () => { previewVersion++; selectedFile = undefined; get('attachment-preview-content').replaceChildren(); };

  function attachments(element: HTMLElement, files: AttachmentInfo[], draft = false): void {
    element.replaceChildren();
    element.hidden = files.length === 0;
    for (const file of files) {
      const group = document.createElement('span');
      group.className = 'attachment-chip';
      const details = file.mime + ' · ' + new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(file.size / 1024) + ' KiB' +
        (file.parts > 1 ? ' · part ' + (file.part + 1) + '/' + file.parts : '');
      const open = button('Preview ' + file.name + ' · ' + details, file.name + ' · ' + details);
      open.onclick = () => showAttachment(file, draft);
      group.append(open);
      if (draft) {
        const remove = iconButton('clear', 'Remove ' + file.name);
        remove.classList.add('icon-small');
        remove.onclick = () => void run({ type: 'remove-attachment', id: file.id });
        group.append(remove);
      }
      element.append(group);
    }
  }

  const addAttachments = get<HTMLButtonElement>('attach-files');
  addAttachments.onclick = () => showMenu(addAttachments, [
    { label: 'Add files', action: () => void run({ type: 'attach' }) },
    { label: 'Add images', action: () => void run({ type: 'attach', imagesOnly: true }) },
  ], 'Add attachments');
  desktop.onAttachments(target, (library, error) => {
    if (error) showError(new Error(error));
    if (library && library.workspaceId === callbacks.get()?.workspaceId) callbacks.apply(library);
  });

  function render(): void {
    const library = callbacks.get();
    if (!library) return;
    if (presentedWorkspace !== library.workspaceId) {
      presentedWorkspace = library.workspaceId;
      searchVersion++;
      search.value = '';
      matches = [];
    }
    attachments(draftAttachments, library.current.attachments, true);
    renderList();
  }
  return { render, run, attachments };
}
