import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { FileSystemAdapter, getAllTags, TFolder, type App } from "obsidian";
import type { VaultIndex } from "../api/protocol";
import { noteVector } from "./note-vector";
import { cleanLine, folderFor, maxSourceBytes, noteLimit, safeFolder, summarizeVaultNote, vaultKey } from "./vault-note";

export function indexFolders(app: App, output: string) {
  return app.vault.getAllLoadedFiles().filter((file): file is TFolder => file instanceof TFolder && !file.isRoot() && safeFolder(file.path, output) !== null)
    .sort((a, b) => a.path.localeCompare(b.path));
}

export async function scanIndex(app: App, selected: string[], output: string, salt: string, working: () => boolean): Promise<VaultIndex> {
  if (!(app.vault.adapter instanceof FileSystemAdapter)) throw new Error("笔记索引需要使用桌面本地库。");
  const adapter = app.vault.adapter;
  const root = await realpath(adapter.getBasePath());
  const samePath = (one: string, two: string) => one.normalize("NFC") === two.normalize("NFC");
  async function inLocalVault(path: string) {
    try { return samePath(await realpath(adapter.getFullPath(path)), resolve(root, ...path.split("/"))); }
    catch { return false; }
  }
  const available = new Set(indexFolders(app, output).map(folder => folder.path));
  const folders = new Map<string, string>();
  for (const folder of [...new Set(selected)]) {
    if (!working()) return { folders: [], notes: [] };
    if (available.has(folder) && await inLocalVault(folder)) folders.set(folder, await vaultKey(salt, "folder", folder));
  }
  const paths = [...folders.keys()], notes: VaultIndex["notes"] = [];
  for (const file of app.vault.getMarkdownFiles().sort((a, b) => a.path.localeCompare(b.path))) {
    if (!working()) return { folders: [], notes: [] };
    const path = file.path, folder = folderFor(path, paths, output);
    if (!folder || file.stat.size > maxSourceBytes || !await inLocalVault(path)) continue;
    const raw = await app.vault.cachedRead(file);
    if (!working()) return { folders: [], notes: [] };
    if (file.path !== path || !await inLocalVault(path)) continue;
    const summary = summarizeVaultNote(raw), title = cleanLine(file.basename, 120);
    if (!summary || !title) continue;
    if (notes.length === noteLimit) throw new Error("每台设备最多上传 400 条笔记，请缩小所选范围。");
    const cache = app.metadataCache.getFileCache(file);
    const tags = [...new Set((cache ? getAllTags(cache) ?? [] : []).map(tag => cleanLine(tag, 40)).filter(Boolean))].sort().slice(0, 8);
    notes.push({ key: await vaultKey(salt, "note", path), folder: folders.get(folder)!, title, tags, summary,
      vector: noteVector([title, ...tags, summary].join(" ")) });
  }
  return { folders: [...folders.values()], notes };
}
