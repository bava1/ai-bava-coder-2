import type { ApprovalApi } from '../backend/app/preload/approval-preload.cjs';
import type { ApprovalDecision, Review } from '../backend/agent/security/approval-manager.cjs';

declare global { interface Window { approval: ApprovalApi; } }
const element = (id: string) => document.getElementById('approval-' + id)!;
const details = element('details');
const buttons = Object.fromEntries(['reject', 'once', 'session'].map((id) => [id, element(id) as HTMLButtonElement]));
const inline = location.hostname === 'inline-approval';
let pressed: EventTarget | null = null;
if (inline) {
  document.body.classList.add('approval-inline');
  element('status').hidden = false;
  element('leave').hidden = false;
  element('leave').onclick = (event) => { if (event.isTrusted) void window.approval.leave().catch(() => undefined); };
  window.approval.viewport((height, offset) => {
    pressed = null;
    document.body.style.setProperty('--approval-height', height + 'px');
    document.body.style.setProperty('--approval-offset', -offset + 'px');
  });
  window.addEventListener('wheel', (event) => {
    if (!event.isTrusted || event.ctrlKey || !event.deltaY) return;
    const scroll = document.querySelector('main')!;
    const inside = event.target instanceof Node && scroll.contains(event.target);
    if (inside && (event.deltaY > 0 ? scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 1 : scroll.scrollTop > 0)) return;
    event.preventDefault();
    window.approval.scroll(Math.max(-1200, Math.min(1200, event.deltaY * (event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? 180 : 1))));
  }, { passive: false });
  document.addEventListener('pointerdown', (event) => {
    if (event.isTrusted && event.button === 0) pressed = event.target;
  });
  document.addEventListener('pointercancel', () => { pressed = null; });
}
let review: Review | undefined;

function add(tag: string, text: string, container: HTMLElement = details): HTMLElement {
  const item = document.createElement(tag);
  item.textContent = text;
  container.append(item);
  return item;
}

async function decide(event: MouseEvent, choice: ApprovalDecision): Promise<void> {
  if (!review || !event.isTrusted || event.detail > 1) return;
  if (inline && (event.detail ? pressed !== event.currentTarget : document.activeElement !== event.currentTarget)) return;
  pressed = null;
  for (const button of Object.values(buttons)) button.disabled = true;
  try { await window.approval.decide(review.id, review.fingerprint, choice); }
  catch {
    element('error').textContent = inline ? 'This decision could not be recorded. Return to the pending card.' :
      'The decision could not be recorded. Focus this window or close the review.';
    for (const button of Object.values(buttons)) button.disabled = false;
  }
}

for (const choice of ['reject', 'once', 'session'] as const) buttons[choice]!.onclick = (event) => void decide(event, choice);

try {
  review = await window.approval.get();
  element('workspace').textContent = 'Workspace: ' + review.workspace;
  element('description').textContent = review.description;
  element('title').textContent = {
    changes: 'Review proposed changes', undo: 'Review undo', test: 'Approve test run', command: 'Approve Workspace command', policy: 'Confirm approval policy',
  }[review.kind];
  if (review.kind === 'policy') {
    add('p', 'The permissions below allow file changes, test runs or Undo in this Workspace without an individual prompt, as listed.');
    for (const capability of review.capabilities) add('p', capability);
    add('p', 'Project tests run with your Windows account permissions. Test execution is not sandboxed.');
  } else if (review.kind === 'test' || review.kind === 'command') {
    add('pre', [
      'Program: ' + review.program, 'Arguments: ' + JSON.stringify(review.args),
      'Working directory: ' + (review.kind === 'command' ? review.cwd : review.workspace),
      ...(review.kind === 'command' && review.environment ? ['Python environment: ' + (review.environment === 'venv' ? 'Project .venv' : 'System')] : []),
      ...(review.kind === 'command' && review.background ? ['Background: Yes', 'Host: 127.0.0.1', 'Port: ' + review.port] : []),
      'Timeout: ' + review.timeoutMs / 1000 + ' s',
      review.kind === 'test' ? 'Project tests run with your Windows account permissions. Test execution is not sandboxed.' :
        review.projectCode
          ? 'Project code runs with your Windows account permissions. It can change or delete files or databases, including outside the Workspace, and access the network.'
          : 'This command reads local information. Its output is available to the agent and may contain project data.',
    ].join('\n'));
  } else {
    for (const file of review.files) {
      const section = add('details', '');
      section.className = 'approval-diff';
      add('summary', file.operation + ' · ' + file.path + ' — View diff', section);
      const diff = add('pre', '', section);
      for (const { kind, text } of file.diff) {
        const row = document.createElement('span');
        row.className = 'diff-line diff-' + kind;
        row.textContent = ({ added: '+', removed: '−', same: ' ' })[kind] + ' ' + text.replaceAll('\r', '␍').replaceAll('\ufeff', '⟨BOM⟩');
        diff.append(row);
      }
    }
  }
  if (review.kind !== 'policy' && review.allowSession) {
    buttons.session!.hidden = false;
    buttons.once!.textContent = 'Approve Once';
  }
  for (const button of Object.values(buttons)) button.disabled = false;
} catch {
  element('error').textContent = inline ? 'The review could not be loaded. Stop the current task.' :
    'The review could not be loaded. Close this window to decline.';
}
