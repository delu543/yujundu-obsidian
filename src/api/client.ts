import { requestUrl } from "obsidian";
import type { Change, ChangePage, Paired, Pairing, SyncFile, VaultIndex } from "./protocol";
import type { SyncApi } from "../vault/vault-sync";

export const defaultOrigin = "https://read.dream-maker.xyz";
export function validOrigin(value: string) {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error("请输入站点地址，例如 " + defaultOrigin + "。"); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw new Error("请输入 HTTPS 的站点根地址。本地测试可用环回地址。");
  return url.origin;
}

export class SyncProblem extends Error {
  constructor(readonly status: number, message: string, readonly wait = 0) { super(message); }
}

export class LibraryClient implements SyncApi {
  constructor(readonly origin: string, private readonly bearer?: string) {}
  private async api<T>(route: string, payload?: object, method = payload ? "POST" : "GET") {
    const response = await requestUrl({
      url: new URL("/api/kb/v1/" + route, this.origin).href, method, throw: false,
      headers: { Accept: "application/json", ...(this.bearer ? { Authorization: "Bearer " + this.bearer } : {}) },
      ...(payload ? { contentType: "application/json", body: JSON.stringify(payload) } : {}),
    });
    if (response.status < 200 || response.status >= 300) {
      const wait = Number(Object.entries(response.headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1]);
      const message = response.status === 401 ? "网站授权已失效，请重新配对。"
        : response.status === 403 && route === "vault/notes" ? "网站的笔记索引授权已关闭。"
        : response.status === 429 ? "站点暂时限制了同步频率，已保留同步位置。"
        : response.status === 410 ? "配对码已过期，请重新开始。"
        : response.status === 404 ? "这个站点暂未提供所请求的同步内容。"
        : "网站暂时无法同步，请稍后再试。";
      throw new SyncProblem(response.status, message, Number.isFinite(wait) ? Math.max(0, Math.min(wait, 120)) : 0);
    }
    return response.json as T;
  }
  start(label: string, proofHash: string, vaultWrite = false) { return this.api<Pairing>("device", { action: "start", label, proofHash, ...(vaultWrite ? { vaultWrite } : {}) }); }
  poll(deviceCode: string, bearer: string) { return this.api<Paired>("device", { action: "poll", deviceCode, bearer }); }
  page(cursor: string | null) {
    const query = new URLSearchParams({ limit: "24" });
    if (cursor) query.set("cursor", cursor);
    return this.api<ChangePage>("changes?" + query);
  }
  async resource(change: Change) {
    try {
      const { files } = await this.api<{ files: SyncFile[] }>(change.kind + "/" + encodeURIComponent(change.id));
      if (!Array.isArray(files)) throw new Error("同步文件响应格式不正确。");
      return files;
    } catch (error) {
      if (error instanceof SyncProblem && error.status === 404) return null;
      throw error;
    }
  }
  vaultStatus() { return this.api<{ revision: number }>("vault/notes"); }
  uploadVault(index: VaultIndex, revision: number) { return this.api<{ indexed: number; revision: number }>("vault/notes", { ...index, revision }); }
  clearVault() { return this.api<{ cleared: boolean }>("vault/notes", undefined, "DELETE"); }
}

export async function deviceSecret() {
  const random = crypto.getRandomValues(new Uint8Array(32));
  const bearer = "yjd_kb_v1_" + btoa(String.fromCharCode(...random)).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bearer));
  const proofHash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return { bearer, proofHash };
}
