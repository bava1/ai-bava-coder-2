import type { ChatApproval, ContextSource } from '../../../shared/types/chat.cjs';
import { iconButton } from '../../ui/ui-controls.mjs';

export function appendContextSources(
  card: HTMLElement,
  sources: ContextSource[],
  hooks: {
    hasChat: (chatId: string) => boolean;
    onOpenChat: (chatId: string, messageId?: string) => Promise<void>;
  },
): void {
  if (!sources.length) return;
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
  const details = document.createElement('details');
  details.className = 'context-sources';
  const summary = document.createElement('summary');
  summary.textContent = 'Context sources (' + sources.length + ')';
  details.append(summary);
  const list = document.createElement('ul');
  for (const source of sources) {
    const entry = document.createElement('li');
    const type = source.kind === 'history' || source.chatId ? 'Chat history' : 'Project memory';
    const title = document.createElement('strong');
    title.textContent = source.title;
    title.title = source.title;
    const kind = document.createElement('span');
    kind.className = 'source-type';
    kind.textContent = type;
    const brief = document.createElement('small');
    const text = source.text.replace(/```[\s\S]*?(?:```|$)/g, ' [code] ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[#>*_`~]+/g, ' ').replace(/\s+/g, ' ').trim();
    brief.textContent = text.length > 90 ? text.slice(0, 87).trimEnd() + '…' : text || 'Open the saved source excerpt.';
    const button = iconButton('external', 'View source: ' + source.title);
    button.classList.add('icon-small');
    button.onclick = () => {
      const dialog = el<HTMLDialogElement>('context-source-dialog');
      el('context-source-title').textContent = type + ' · ' + source.title;
      const content = el('context-source-text');
      content.textContent = source.text;
      const link = el<HTMLButtonElement>('context-source-open');
      const sourceChat = source.chatId;
      link.hidden = !sourceChat || !hooks.hasChat(sourceChat);
      link.onclick = async () => {
        dialog.close();
        if (sourceChat) await hooks.onOpenChat(sourceChat, source.messageId);
      };
      dialog.showModal();
      content.scrollTop = 0;
    };
    entry.append(kind, title, brief, button);
    list.append(entry);
  }
  details.append(list);
  card.append(details);
}

export function appendApprovalHistoryCard(
  messages: HTMLElement,
  review: ChatApproval,
  clock: Intl.DateTimeFormat,
): void {
  const labels = { command: 'Command approval', changes: 'File changes approval', test: 'Test approval', undo: 'Undo approval' };
  const statuses = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled', interrupted: 'Interrupted' };
  const article = document.createElement('article');
  article.dataset.approvalId = review.id;
  if (review.status === 'pending') {
    article.className = 'message approval-anchor';
    article.textContent = 'Waiting for approval…';
    messages.append(article);
    return;
  }
  article.className = 'message approval-history';
  article.dataset.status = review.status;
  const heading = document.createElement('h3');
  heading.textContent = labels[review.kind];
  const status = document.createElement('span');
  status.className = 'badge';
  status.textContent = statuses[review.status];
  const time = document.createElement('time');
  time.dateTime = new Date(review.at).toISOString();
  time.textContent = clock.format(review.at);
  if (!review.details && !review.result) {
    article.append(heading, status, time);
  } else {
    heading.textContent = review.details?.title ?? heading.textContent;
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.className = 'approval-summary';
    summary.append(heading, status, time);
    details.append(summary);
    const facts = document.createElement('pre');
    facts.textContent = [labels[review.kind], ...(review.details?.lines ?? []), ...(review.result ?
      ['Execution: ' + review.result.status + (review.result.exitCode === undefined ? '' : ' · exit ' + review.result.exitCode)] : [])].join('\n');
    details.append(facts);
    for (const file of review.details?.files ?? []) {
      const fileDetails = document.createElement('details');
      const label = document.createElement('summary');
      label.textContent = file.operation + ' · ' + file.path;
      const diff = document.createElement('pre');
      for (const line of file.diff) {
        const row = document.createElement('span');
        row.className = 'diff-line diff-' + line.kind;
        row.textContent = ({ added: '+ ', removed: '− ', same: '  ' })[line.kind] + line.text;
        diff.append(row);
      }
      fileDetails.append(label, diff);
      details.append(fileDetails);
    }
    article.append(details);
  }
  messages.append(article);
}
