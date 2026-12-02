import { win32 } from 'node:path';
import { ChatError } from '../../providers/contract/llm-provider.cjs';

const blocked = /^(?:node_modules|dist|release|logs|build|coverage|vendor|secrets?|credentials?|desktop-state\.json|nvidia-key\.bin|openrouter-key\.bin|provider-models\.json)$/i;
const sensitiveName = /(?:[._ -]|^)(?:secrets?|tokens?|credentials?|passwords?|api[._ -]?keys?|private[._ -]?keys?|id_(?:rsa|ed25519|dsa|ecdsa))(?=[._ -]|$)|\.(?:pem|key|pfx|p12|keystore|kdbx|jks|ppk|env|tfstate|log)$/i;
const invalid = /[<>:"|?*\x00-\x1f]|\p{C}/u;
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const allowedDotfiles = /^\.(?:gitignore|gitattributes|editorconfig|dockerignore|npmrc|python-version|nvmrc|node-version|prettierrc(?:\.[a-z]+)?|eslintrc(?:\.[a-z]+)?|ruff\.toml|flake8|coveragerc|env\.(?:example|sample|template))$/i;

export function validPart(part: string): boolean {
  return part.length > 0 && part.length <= 255 && !invalid.test(part) && !device.test(part) &&
    !/[. ]$/.test(part);
}

export function visiblePart(part: string): boolean {
  return validPart(part) && (!part.startsWith('.') || allowedDotfiles.test(part)) && !blocked.test(part) && !sensitiveName.test(part);
}

export function workspaceParts(path: string): string[] {
  if (path === '.') return [];
  if (path.length === 0 || path.length > 240) throw new ChatError('Use a relative path inside the Workspace.');
  const parts = path.split(/[\\/]/);
  if (parts.length > 12 || !parts.every(visiblePart)) {
    throw new ChatError('The path is outside the Workspace or blocked by the read-only safety policy.');
  }
  return parts;
}

export function inside(parent: string, candidate: string): boolean {
  const relative = win32.relative(parent.toLowerCase(), candidate.toLowerCase());
  return !win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\');
}
