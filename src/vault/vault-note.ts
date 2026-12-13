import { safeVaultPath } from "./vault-sync";

export const noteLimit = 400;
export const folderLimit = 20;
export const maxSourceBytes = 512 * 1024;

export function safeFolder(path: string, output: string) {
  try {
    const name = safeVaultPath(path);
    return name === output || name.startsWith(output + "/") ? null : name;
  } catch { return null; }
}

export function folderFor(path: string, folders: string[], output: string) {
  if (!safeFolder(path, output) || !path.toLowerCase().endsWith(".md")) return undefined;
  return folders.filter(folder => path.startsWith(folder + "/")).sort((a, b) => b.length - a.length)[0];
}

export function cleanLine(text: string, limit: number) {
  return [...text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().normalize("NFC")].slice(0, limit).join("");
}

export function summarizeVaultNote(raw: string) {
  if (/^%% 与君读:(?:开始|结束) %%\r?$/mu.test(raw)) return "";
  let fenced = "";
  const prose = raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, "")
    .replace(/<!--[\s\S]*?-->|%%[\s\S]*?%%/gu, " ")
    .split(/\r?\n/u).flatMap((line) => {
      const mark = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1]?.[0];
      if (mark) { if (!fenced || mark === fenced) fenced = fenced ? "" : mark; return []; }
      return fenced ? [] : [line];
    }).join("\n")
    .replace(/!?\[\[[^\]\r\n]+\]\]|!\[[^\]]*\]\([^)]*\)/gu, " ")
    .replace(/\[([^\]\n]+)\]\([^)]*\)/gu, "$1")
    .replace(/^\s*(?:#{1,6}|>|[-*+]\s)\s*/gmu, "")
    .replace(/`[^`\n]*`|https?:\/\/[^\s<>"）)]+/gu, " ");
  const chars = [...cleanLine(prose, 1200)];
  if (chars.length < 12) return "";
  const limit = Math.min(299, Math.floor(chars.length * 0.72));
  // Leave part of the original on the device even for a short note.
  const head = chars.slice(0, limit).join("");
  const boundary = Math.max(...["。", "！", "？", ".", "!", "?"].map(mark => head.lastIndexOf(mark)));
  return boundary > head.length / 2 ? head.slice(0, boundary + 1).trim() : head.trimEnd() + "…";
}

export async function vaultKey(salt: string, namespace: "folder" | "note", path: string) {
  const bytes = new TextEncoder().encode(salt + "\n" + namespace + "\n" + path.normalize("NFC"));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), value => value.toString(16).padStart(2, "0")).join("");
}
