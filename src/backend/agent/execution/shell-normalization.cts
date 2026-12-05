import { ChatError } from '../../../shared/utils/errors.cjs';
import { workspaceText } from './workspace-tools.cjs';

const destructiveShellPattern =
  /(?:^|[;&|]\s*)format(?:\.com)?(?:\s+[a-z]:|\s+\/[a-z]|\s*$)|\b(?:diskpart|bcdedit|bootrec|vssadmin\s+delete|wbadmin|Clear-Disk|Format-Volume|Remove-Partition|Set-ExecutionPolicy|takeown)\b|\b(?:reg\s+(?:delete|add|import)\s+HK(?:LM|CR|U)|net\s+(?:user|localgroup)|sc(?:\.exe)?\s+(?:delete|config)|icacls\s+[a-z]:\\windows)|(?:^|[;&|]\s*)(?:rm|rmdir|del|erase|rd|Remove-Item)\b[^\n;|&]*(?:[a-z]:\\(?:windows|program files|users\b)|[\\/]\.\.(?:[\\/]|$))|(?:nvidia-key\.bin|desktop-state\.json|coding-history\.bin)/i;

export function assertSafeShellCommand(script: string): void {
  if (destructiveShellPattern.test(script)) {
    throw new ChatError('Blocked potentially destructive system-wide or protected-state command.', 'invalid_arguments');
  }
  workspaceText(Buffer.from(script));
}

type ChainOp = 'start' | '&&' | '||' | ';';

function splitShellChains(command: string): Array<{ op: ChainOp; cmd: string }> {
  const parts: Array<{ op: ChainOp; cmd: string }> = [];
  let quote: '"' | "'" | null = null;
  let depth = 0;
  let current = '';
  let nextOp: ChainOp = 'start';
  const push = (op: ChainOp) => {
    const trimmed = current.trim();
    if (trimmed) parts.push({ op: nextOp, cmd: trimmed });
    current = '';
    nextOp = op;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== '`') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '(' || ch === '{') { depth++; current += ch; continue; }
    if ((ch === ')' || ch === '}') && depth > 0) { depth--; current += ch; continue; }
    if (depth === 0 && ch === '&' && command[i + 1] === '&') { push('&&'); i++; continue; }
    if (depth === 0 && ch === '|' && command[i + 1] === '|') { push('||'); i++; continue; }
    if (depth === 0 && ch === ';') { push(';'); continue; }
    current += ch;
  }
  const trimmed = current.trim();
  if (trimmed) parts.push({ op: nextOp, cmd: trimmed });
  return parts;
}

function tokenizeShellArgs(text: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ''; }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function translateGrepToSelectString(argsPart: string, piped: boolean): string | undefined {
  const tokens = tokenizeShellArgs(argsPart);
  let simpleMatch = false;
  let notMatch = false;
  let before = 0;
  let after = 0;
  const positional: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === '--') { positional.push(...tokens.slice(i + 1)); break; }
    if (tok.startsWith('-') && tok.length > 1) {
      if (tok === '-A' && /^\d+$/.test(tokens[i + 1] ?? '')) { after = Number(tokens[++i]); continue; }
      if (tok === '-B' && /^\d+$/.test(tokens[i + 1] ?? '')) { before = Number(tokens[++i]); continue; }
      if (tok === '-C' && /^\d+$/.test(tokens[i + 1] ?? '')) { const n = Number(tokens[++i]); before = n; after = n; continue; }
      const shortA = /^-([ABC])(\d+)$/.exec(tok);
      if (shortA) {
        const n = Number(shortA[2]);
        if (shortA[1] === 'A') after = n;
        else if (shortA[1] === 'B') before = n;
        else { before = n; after = n; }
        continue;
      }
      if (/^-[iEFvnrRl]+$/.test(tok)) {
        if (tok.includes('F')) simpleMatch = true;
        if (tok.includes('v')) notMatch = true;
        continue;
      }
      return undefined;
    }
    positional.push(tok);
  }
  if (!positional.length) return undefined;
  const [pattern, ...files] = positional;
  if (piped && files.length) return undefined;
  const flags = [
    '-Pattern', psSingleQuote(pattern!),
    ...(!piped && files.length ? ['-Path', files.map(psSingleQuote).join(', ')] : []),
    ...(simpleMatch ? ['-SimpleMatch'] : []),
    ...(notMatch ? ['-NotMatch'] : []),
    ...(before > 0 || after > 0 ? ['-Context', `${before},${after}`] : []),
  ];
  return `Select-String ${flags.join(' ')}`;
}

function normalizeShellSegment(segment: string): string {
  let text = segment.trim()
    .replace(/&>\s*(?:\/dev\/null|nul(?=\s|$|;|\||&))/gi, '*>$null')
    .replace(/2>\s*(?:\/dev\/null|nul(?=\s|$|;|\||&))/gi, '2>$null')
    .replace(/(^|\s)1?>\s*(?:\/dev\/null|nul(?=\s|$|;|\||&))/gi, '$1>$null');
  const ifExistMatch = /^if\s+(?:(not)\s+)?exist\s+(\S+)\s+(.+)$/i.exec(text);
  if (ifExistMatch) {
    const cond = ifExistMatch[1] ? `-not (Test-Path ${ifExistMatch[2]})` : `(Test-Path ${ifExistMatch[2]})`;
    return `if (${cond}) { ${normalizeShellSegment(ifExistMatch[3]!)} }`;
  }
  const exportMatch = /^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.+)$/i.exec(text);
  if (exportMatch) {
    const val = exportMatch[2]!.trim().replace(/^(['"])(.*)\1$/, '$2').replace(/'/g, "''");
    return `$env:${exportMatch[1]} = '${val}'`;
  }
  const sleepMatch = /^(?:sleep|timeout(?:\s+\/t)?)\s+(\d+)(?:\s+\/nobreak)?(?:\s*[12]?>\$null)?$/i.exec(text);
  if (sleepMatch) return `Start-Sleep -Seconds ${sleepMatch[1]}`;
  const whichMatch = /^(?:which|command\s+-v)\s+(.+)$/i.exec(text);
  if (whichMatch) {
    const target = whichMatch[1]!.trim().replace(/^python3$/i, 'python');
    return `$__cmd = Get-Command ${target} -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source; if ($__cmd) { $__cmd } else { $global:LASTEXITCODE = 1 }`;
  }
  const dirSlashMatch = /^dir\s+(\/.*)$/i.exec(text);
  if (dirSlashMatch) return `cmd.exe /c dir ${dirSlashMatch[1]}`;
  const lsMatch = /^ls\s+-(?:la|al|l|a)(?:\s+(.*))?$/i.exec(text);
  if (lsMatch) return lsMatch[1] ? `Get-ChildItem -Force ${lsMatch[1]}` : 'Get-ChildItem -Force';
  const mkdirMatch = /^mkdir\s+-p\s+(.+)$/i.exec(text);
  if (mkdirMatch) return `New-Item -ItemType Directory -Force -Path ${mkdirMatch[1]} | Out-Null`;
  const touchMatch = /^touch\s+(.+)$/i.exec(text);
  if (touchMatch) return `New-Item -ItemType File -Force -Path ${touchMatch[1]} | Out-Null`;
  const rmMatch = /^rm\s+-(?:rf|fr|r|f)\s+(.+)$/i.exec(text);
  if (rmMatch) return `Remove-Item -Recurse -Force -ErrorAction SilentlyContinue ${rmMatch[1]}`;
  const delMatch = /^(?:del|erase)(?:\s+\/[a-z])*\s+(.+)$/i.exec(text);
  if (delMatch) return `Remove-Item -Force -ErrorAction SilentlyContinue ${delMatch[1]}`;
  const cpMatch = /^cp\s+-(?:r|rf|a)\s+(\S+)\s+(\S+)$/i.exec(text);
  if (cpMatch) return `Copy-Item -Recurse -Force ${cpMatch[1]} ${cpMatch[2]}`;
  const headMatch = /^head(?:\s+(?:-(?:n\s*)?)?(\d+))?\s+([^|\s].*)$/i.exec(text);
  if (headMatch && !text.includes('|')) return `Get-Content -TotalCount ${headMatch[1] ?? '10'} ${headMatch[2]}`;
  const tailMatch = /^tail(?:\s+(?:-(?:n\s*)?)?(\d+))?\s+([^|\s].*)$/i.exec(text);
  if (tailMatch && !text.includes('|')) return `Get-Content -Tail ${tailMatch[1] ?? '10'} ${tailMatch[2]}`;
  const grepMatch = /^grep\s+(.+)$/i.exec(text);
  if (grepMatch && !text.includes('|')) {
    const translated = translateGrepToSelectString(grepMatch[1]!, false);
    if (translated) return translated;
  }
  text = text
    .replace(/\|\s*head(?:\s+(?:-(?:n\s*)?)?(\d+))?(?=\s*(?:\||$))/gi, (_m, n: string | undefined) => `| & { begin { $i = 0 } process { if ($i -lt ${n ?? '10'}) { $_ }; $i++ } }`)
    .replace(/\|\s*tail(?:\s+(?:-(?:n\s*)?)?(\d+))?(?=\s*(?:\||$))/gi, (_m, n: string | undefined) => `| Select-Object -Last ${n ?? '10'}`)
    .replace(/\|\s*grep\s+([^|]+)(?=\s*(?:\||$))/gi, (full, body: string) => {
      const translated = translateGrepToSelectString(body, true);
      return translated ? '| ' + translated : full;
    })
    .replace(/(^|\|\s*)python3(?=\s|$)/gi, '$1python');
  return text.replace(/(^|\|\s*)curl(?=\s|$)/gi, '$1curl.exe');
}

export function buildPowerShellScript(rawCommand: string): string {
  const chains = splitShellChains(rawCommand).map(({ op, cmd }) => ({ op, cmd: normalizeShellSegment(cmd) }));
  const header = '$OutputEncoding = [System.Text.Encoding]::UTF8; try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; $__exit = 0; $__failed = 0;';
  const evalExit = '$__exit = if (-not $?) { if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { $LASTEXITCODE } else { 1 } } elseif ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { $LASTEXITCODE } else { 0 }';
  const body = chains.map(({ op, cmd }, index) => {
    const run = `$global:LASTEXITCODE = 0; ${cmd}; ${evalExit}`;
    if (index === 0) return run;
    if (op === ';') return `if ($__exit -ne 0 -and $__failed -eq 0) { $__failed = $__exit }; ${run}`;
    if (op === '&&') return `if ($__exit -eq 0) { ${run} }`;
    return `if ($__exit -ne 0) { ${run} }`;
  }).join('; ');
  return `${header} ${body}; if ($__exit -eq 0 -and $__failed -ne 0) { $__exit = $__failed }; exit $__exit`;
}

export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

export function isPowerShellTestSuite(args: readonly string[]): boolean {
  const cmdIndex = args.findIndex((a) => /^-c(?:ommand)?$/i.test(a));
  const body = cmdIndex >= 0 ? args.slice(cmdIndex + 1).join(' ') : args.join(' ');
  for (const raw of body.split(/[\r\n;|&{}]+/)) {
    let segment = raw.trim();
    if (!segment || segment.startsWith('$') || /^(?:try|catch|else|exit|if\s*\()/i.test(segment)) continue;
    segment = segment.replace(/^&\s*/, '');
    if (/(?:^|\s)(?:--version|-V|--help|-h)(?:\s|$)/.test(segment)) continue;
    if (/^(?:(?:["'][^"']*["']|python(?:3)?(?:\.exe)?)\s+(?:-[^\s]+\s+)*-m\s+|npx(?:\.cmd)?\s+(?:--[a-z-]+\s+)*)?(?:[^\s"'|;&]*[\\/])?(?:pytest|unittest|vitest|jest|mocha)(?:\.exe|\.cmd)?(?:\s|$)/i.test(segment)) {
      return true;
    }
  }
  return false;
}

export function isInspectionPowerShell(args: readonly string[]): boolean {
  const script = args.join(' ');
  if (!script) return false;
  if (/(?:>>|(?<![2*&1])>(?!\$null))/.test(script)) return false;
  if (/\b(?:Remove-Item|New-Item|Copy-Item|Move-Item|Set-Content|Add-Content|Out-File|Clear-Content|pip|npm|node|python|pytest|uvicorn|fastapi|alembic)\b/i.test(script)) {
    return false;
  }
  return /\b(?:Get-ChildItem|Get-Content|Select-String|Get-Command|cmd\.exe\s+\/c\s+dir|ls|dir|cat|type|pwd|echo|where\.exe|findstr)\b/i.test(script);
}
