import type { Change, ChangePage, FileKind, SyncFile } from "../api/protocol";
import { fileKinds, resourceKinds } from "../api/protocol";

export type ManagedFile = { id: string; resource: string; path: string; type: FileKind; status: "active" | "moved" | "deleted" | "conflict" };
export type Ledger = { cursor: string | null; files: Record<string, ManagedFile> };
export const emptyLedger = (): Ledger => ({ cursor: null, files: {} });

export type VaultWriter = {
  read(path: string): Promise<string | null>;
  create(path: string, markdown: string): Promise<void>;
  edit(path: string, change: (text: string) => string): Promise<boolean>;
};
export type SyncApi = {
  page(cursor: string | null): Promise<ChangePage>;
  resource(change: Change): Promise<SyncFile[] | null>;
};
export type Progress = { written: number; removed: number; protected: number };

const retained = "\n\n此条资料已从与君读撤回。\n\n";
const safeId = /^[a-zA-Z0-9_-]{1,100}$/u;
const exactPath = /^[^\\/:*?"<>|\p{Cc}\p{Cf}]+$/u;

export function safeVaultPath(raw: string, file = false) {
  if (!raw || raw.length > 240) throw new Error("同步目录或文件名无效。");
  const parts = raw.split("/");
  if (parts.some(part => !exactPath.test(part) || part === "." || part === ".." || part.startsWith(".") || /[. ]$/u.test(part) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(part)))
    throw new Error("同步目录或文件名无效。");
  if (file && !parts.at(-1)?.endsWith(".md")) throw new Error("同步文件必须为 Markdown。");
  return parts.join("/");
}

function markers(text: string) {
  const begin = [...text.matchAll(/^%% 与君读:开始 %%\r?$/gmu)];
  const end = [...text.matchAll(/^%% 与君读:结束 %%\r?$/gmu)];
  if (begin.length !== 1 || end.length !== 1 || begin[0].index + begin[0][0].length >= end[0].index) return null;
  return { start: begin[0].index + begin[0][0].length, end: end[0].index };
}

function fileId(text: string) {
  const top = /^---\r?\n([\s\S]{0,8192}?)\r?\n---(?:\r?\n|$)/u.exec(text)?.[1];
  if (!top) return null;
  const fields = [...top.matchAll(/^yjd_id:[ \t]*(.*?)\r?$/gmu)];
  if (fields.length !== 1) return null;
  const value = fields[0][1].trim();
  const plain = value.match(/^(?:"([a-zA-Z0-9_-]{1,100})"|'([a-zA-Z0-9_-]{1,100})'|([a-zA-Z0-9_-]{1,100}))$/u);
  return plain?.[1] ?? plain?.[2] ?? plain?.[3] ?? null;
}

export function replaceManagedText(text: string, id: string, content: string) {
  if (fileId(text) !== id) return null;
  const bounds = markers(text);
  if (!bounds) return null;
  const body = text.includes("\r\n") ? content.replace(/\r?\n/gu, "\r\n").replace(/^\r\n/u, "\n") : content.replace(/\r\n/gu, "\n");
  return text.slice(0, bounds.start) + body + text.slice(bounds.end);
}

function ownedContent(markdown: string, id: string) {
  const area = markers(markdown);
  if (!area || fileId(markdown) !== id) throw new Error("收到了无法验证身份的同步文件。");
  return markdown.slice(area.start, area.end);
}

export function detachFile(ledger: Ledger, path: string, movedTo?: string) {
  let changed = false;
  for (const entry of Object.values(ledger.files)) if (entry.path === path || entry.path.startsWith(path + "/")) {
    entry.status = movedTo ? "moved" : "deleted";
    if (movedTo) entry.path = movedTo + entry.path.slice(path.length);
    changed = true;
  }
  return changed;
}

type Worker = {
  ledger: Ledger; root: string; types: ReadonlySet<FileKind>;
  writer: VaultWriter; api: SyncApi; persist: () => Promise<void>;
  working: () => boolean; seen: Progress;
};

async function editManaged(worker: Worker, record: ManagedFile, area: string) {
  let changed = false, valid = false;
  if (!worker.working()) return false;
  const present = await worker.writer.edit(record.path, text => {
    if (!worker.working()) return text;
    const next = replaceManagedText(text, record.id, area);
    valid = next !== null;
    changed = valid && next !== text;
    return next ?? text;
  });
  if (!worker.working()) return false;
  if (!present || !valid) {
    record.status = present ? "conflict" : "deleted";
    worker.seen.protected++;
    await worker.persist();
  }
  return changed;
}

async function syncFile(worker: Worker, resource: string, file: SyncFile) {
  if (!safeId.test(file.id) || !fileKinds.includes(file.type) || typeof file.markdown !== "string") throw new Error("同步文件格式错误。");
  const path = safeVaultPath(worker.root + "/" + safeVaultPath(file.path, true), true);
  const body = ownedContent(file.markdown, file.id);
  const known = Object.hasOwn(worker.ledger.files, file.id) ? worker.ledger.files[file.id] : undefined;
  if (known && known.resource !== resource) throw new Error("同步文件的归属已变化。");
  if (known?.status === "deleted" || known?.status === "moved" || known?.status === "conflict") { worker.seen.protected++; return; }
  if (known) {
    if (await editManaged(worker, known, body)) worker.seen.written++;
    return;
  }
  const record: ManagedFile = { id: file.id, resource, path, type: file.type, status: "active" };
  const existing = await worker.writer.read(path);
  if (!worker.working()) return;
  if (existing === null) {
    await worker.writer.create(path, file.markdown);
    worker.seen.written++;
  } else if (replaceManagedText(existing, record.id, body) === null) {
    record.status = "conflict";
    worker.seen.protected++;
  } else if (await editManaged(worker, record, body)) worker.seen.written++;
  if (!worker.working()) return;
  worker.ledger.files[record.id] = record;
  await worker.persist();
}

async function retire(worker: Worker, resource: string, kept: Set<string>) {
  for (const record of Object.values(worker.ledger.files)) if (record.resource === resource && !kept.has(record.id) &&
    record.status === "active" && worker.types.has(record.type)) {
    if (!worker.working()) return;
    if (await editManaged(worker, record, retained)) worker.seen.removed++;
  }
}

export async function syncVault(options: Omit<Worker, "seen">) {
  const worker: Worker = { ...options, seen: { written: 0, removed: 0, protected: 0 } };
  safeVaultPath(worker.root);
  let pages = 0;
  while (worker.working()) {
    const page = await worker.api.page(worker.ledger.cursor);
    if (!Array.isArray(page.changes) || typeof page.cursor !== "string" ||
      (page.hasMore && (!page.changes.length || page.cursor === worker.ledger.cursor))) throw new Error("服务器同步页无效。");
    for (const change of page.changes) {
      if (!worker.working()) return { ...worker.seen, more: true };
      if (!resourceKinds.includes(change.kind) || !safeId.test(change.id) || !["upsert", "remove"].includes(change.action))
        throw new Error("无法识别这条知识库变更。");
      const key = change.kind + ":" + change.id;
      const files = await worker.api.resource(change);
      const kept = new Set<string>();
      for (const file of files ?? []) if (worker.types.has(file.type)) {
        if (!worker.working()) return { ...worker.seen, more: true };
        await syncFile(worker, key, file);
        kept.add(file.id);
      }
      if (!worker.working()) return { ...worker.seen, more: true };
      await retire(worker, key, kept);
    }
    if (!worker.working()) return { ...worker.seen, more: true };
    const previous = worker.ledger.cursor;
    worker.ledger.cursor = page.cursor;
    try { await worker.persist(); }
    catch (error) { worker.ledger.cursor = previous; throw error; }
    pages++;
    if (!page.hasMore || pages >= 30) return { ...worker.seen, more: page.hasMore };
  }
  return { ...worker.seen, more: true };
}

export function resumeDetached(ledger: Ledger, include: readonly string[]) {
  for (const id of include) {
    if (!Object.hasOwn(ledger.files, id)) continue;
    const record = ledger.files[id];
    if (record.status === "moved" || record.status === "deleted" || record.status === "conflict") delete ledger.files[id];
  }
  ledger.cursor = null;
}
