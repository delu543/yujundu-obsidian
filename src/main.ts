import { App, FuzzySuggestModal, Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, type TFolder, type Vault } from "obsidian";
import { defaultOrigin, deviceSecret, LibraryClient, SyncProblem, validOrigin } from "./api/client";
import { fileKinds, vaultWriteScope, type FileKind, type Pairing } from "./api/protocol";
import { detachFile, emptyLedger, resumeDetached, safeVaultPath, syncVault, type Ledger, type VaultWriter } from "./vault/vault-sync";
import { indexFolders, scanIndex } from "./vault/note-scanner";
import { folderFor, folderLimit, safeFolder } from "./vault/vault-note";

type Preferences = { origin: string; folder: string; deviceLabel: string; onStart: boolean; enabled: boolean; types: FileKind[] };
type Persisted = { prefs: Preferences; ledgers: Record<string, Ledger> };
type Pending = Pairing & { bearer: string; deadline: number; nextPoll: number; writesVault: boolean };
type IndexPrefs = { enabled: boolean; folders: string[] };
const vaultAuth = "yjd-sync-device";
const validSecretId = /^yjd-sync-[a-f0-9-]{36}$/u;
const fileLabels: Record<FileKind, string> = { book: "书籍信息", archive: "读书档案", excerpt: "划线和想法", concept: "概念", link: "跨书连接" };
const defaultPrefs: Preferences = { origin: defaultOrigin, folder: "与君读", deviceLabel: "Obsidian", onStart: true, enabled: true,
  types: ["archive", "excerpt", "concept", "link"] };

function writer(vault: Vault, working: () => boolean): VaultWriter {
  function markdown(path: string) {
    const file = vault.getAbstractFileByPath(path);
    if (file && !(file instanceof TFile)) throw new Error("目标路径已有同名目录。");
    return file instanceof TFile ? file : null;
  }
  return {
    async read(path) { const file = markdown(path); return file ? vault.read(file) : null; },
    async create(path, text) {
      const parts = path.split("/").slice(0, -1);
      let folder = "";
      for (const part of parts) {
        if (!working()) return;
        folder = folder ? folder + "/" + part : part;
        if (!vault.getAbstractFileByPath(folder)) {
          try { await vault.createFolder(folder); }
          catch (error) { if (!vault.getAbstractFileByPath(folder)) throw error; }
        }
      }
      if (working()) await vault.create(path, text);
    },
    async edit(path, transform) {
      const file = markdown(path);
      if (!file) return false;
      await vault.process(file, transform);
      return true;
    },
  };
}

export default class YujunduSync extends Plugin {
  data: Persisted = { prefs: { ...defaultPrefs }, ledgers: {} };
  pending: Pending | null = null;
  bearer: string | null = null;
  private accountKey: string | null = null;
  private secretId: string | null = null;
  canIndex = false;
  index: IndexPrefs = { enabled: false, folders: [] };
  indexStatus = "笔记索引未开启";
  private indexEpoch = 0;
  private indexDue = 0;
  private indexExplicit = false;
  private indexBusy = false;
  private syncQueued = false;
  private starting = false;
  status = "等待连接";
  busy = false;
  private polling = false;
  private epoch = 0;
  private saved = Promise.resolve();
  private statusBar!: HTMLElement;
  private tab!: SyncSettings;

  async onload() {
    const stored = await this.loadData() as Partial<Persisted> | null;
    if (stored?.prefs) {
      const prefs = { ...defaultPrefs, ...stored.prefs };
      try { validOrigin(prefs.origin); safeVaultPath(prefs.folder); }
      catch { prefs.origin = defaultOrigin; prefs.folder = defaultPrefs.folder; }
      prefs.types = Array.isArray(prefs.types) ? prefs.types.filter(kind => fileKinds.includes(kind)) : defaultPrefs.types;
      this.data.prefs = prefs;
    }
    this.data.ledgers = stored?.ledgers && typeof stored.ledgers === "object" ? stored.ledgers : {};
    const local = this.app.loadLocalStorage(vaultAuth) as { origin?: unknown; secretId?: unknown; accountKey?: unknown; scopes?: unknown } | null;
    if (local?.origin === this.data.prefs.origin && typeof local.accountKey === "string" && /^[0-9a-f]{32}$/u.test(local.accountKey) &&
      typeof local.secretId === "string" && validSecretId.test(local.secretId)) {
      this.secretId = local.secretId;
      const credential = this.app.secretStorage.getSecret(local.secretId);
      if (credential && /^yjd_kb_v1_[A-Za-z0-9_-]{43}$/u.test(credential)) {
        this.bearer = credential;
        this.accountKey = local.accountKey;
        this.canIndex = Array.isArray(local.scopes) && local.scopes.includes(vaultWriteScope);
      }
    }
    this.statusBar = this.addStatusBarItem();
    this.setStatus(this.bearer ? this.data.prefs.enabled ? "已连接" : "同步暂停" : "等待连接");
    this.tab = new SyncSettings(this.app, this);
    this.addSettingTab(this.tab);
    this.addCommand({ id: "sync-now", name: "立即同步阅读记录", callback: () => void this.sync(true) });
    this.loadIndexPrefs();
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => { this.detached(oldPath, file.path); this.indexChanged(oldPath); this.indexChanged(file.path); }));
    this.registerEvent(this.app.vault.on("delete", file => { this.detached(file.path); this.indexChanged(file.path); }));
    this.registerEvent(this.app.vault.on("create", file => this.indexChanged(file.path)));
    this.registerEvent(this.app.vault.on("modify", file => this.indexChanged(file.path)));
    this.registerInterval(window.setInterval(() => {
      void this.poll();
      if (this.indexDue && Date.now() >= this.indexDue && !this.indexBusy) {
        const explicit = this.indexExplicit;
        this.indexDue = 0; this.indexExplicit = false; void this.updateIndex(explicit);
      }
    }, 1000));
    this.app.workspace.onLayoutReady(() => {
      if (this.data.prefs.onStart && this.data.prefs.enabled && this.bearer) void this.sync();
      if (this.index.enabled) void this.updateIndex();
    });
  }

  onunload() { this.epoch++; this.indexEpoch++; this.indexDue = 0; this.indexExplicit = false; this.pending = null; this.syncQueued = false; }
  get ledger() {
    const key = this.data.prefs.origin + "|" + (this.accountKey ?? "unpaired") + "|" + this.data.prefs.folder;
    return this.data.ledgers[key] ??= emptyLedger();
  }
  async persist() {
    const snapshot = structuredClone(this.data);
    const write = this.saved.then(() => this.saveData(snapshot));
    this.saved = write.catch(() => {});
    await write;
  }
  setStatus(value: string) {
    this.status = value; this.statusBar?.setText("与君读 · " + value);
    this.tab?.updateStatus();
  }
  detached(path: string, movedTo?: string) {
    let changed = false;
    for (const ledger of Object.values(this.data.ledgers)) if (detachFile(ledger, path, movedTo)) changed = true;
    if (changed) void this.persist().catch(() => this.setStatus("暂时无法保存文件状态"));
  }
  async savePreferences(next: Preferences) {
    const prefs = { ...next, origin: validOrigin(next.origin), folder: safeVaultPath(next.folder.trim()), deviceLabel: next.deviceLabel.trim() || "Obsidian" };
    const old = this.data.prefs;
    if (prefs.folder !== old.folder || prefs.enabled !== old.enabled || prefs.types.join(",") !== old.types.join(",")) this.epoch++;
    if (prefs.origin !== old.origin) await this.disconnect();
    this.data.prefs = prefs;
    if (prefs.folder !== old.folder && this.index.enabled) {
      this.indexEpoch++; this.indexDue = Date.now();
    }
    if (this.accountKey && prefs.types.some(type => !old.types.includes(type))) this.ledger.cursor = null;
    await this.persist();
    this.setStatus(this.bearer ? prefs.enabled ? "已连接，设置已保存" : "同步暂停" : "设置已保存，等待连接");
  }
  unlink() {
    this.epoch++; this.indexEpoch++; this.indexDue = 0; this.indexExplicit = false; this.pending = null; this.bearer = null; this.accountKey = null;
    if (this.secretId) this.app.secretStorage.setSecret(this.secretId, "");
    this.secretId = null; this.app.saveLocalStorage(vaultAuth, null);
    this.canIndex = false; this.loadIndexPrefs();
    this.setStatus("等待连接");
    this.tab?.display();
  }
  cancelPair() {
    this.pending = null;
    this.setStatus(this.bearer ? "已连接，已取消配对" : "已取消配对");
    this.tab?.display();
  }
  async start(writesVault = false) {
    if (this.pending || Boolean(this.bearer) !== writesVault || this.starting) return;
    this.starting = true;
    const origin = this.data.prefs.origin, epoch = this.epoch;
    try {
      this.setStatus("正在创建配对码");
      const device = await deviceSecret(), issued = await new LibraryClient(origin).start(this.data.prefs.deviceLabel, device.proofHash, writesVault);
      if (this.epoch !== epoch || this.data.prefs.origin !== origin) return;
      const website = new URL(issued.verificationUri);
      if (website.origin !== origin || website.pathname !== "/account/integrations" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(issued.userCode))
        throw new Error("网站返回的配对信息有误。");
      if (writesVault && !issued.scopes?.includes(vaultWriteScope)) throw new SyncProblem(403, "当前站点暂未开放笔记索引授权。");
      this.pending = { ...issued, writesVault, bearer: device.bearer, deadline: Date.now() + Math.min(issued.expiresIn, 600) * 1000,
        nextPoll: Date.now() + Math.max(issued.interval, 5) * 1000 };
      this.setStatus("等待你在网站确认");
    } catch (error) {
      if (this.epoch !== epoch) return;
      this.setStatus(error instanceof SyncProblem ? error.message : "无法创建配对码，请检查站点地址。");
    }
    finally { this.starting = false; }
    this.tab?.display();
  }
  async poll() {
    const active = this.pending;
    if (!active || this.polling || Date.now() < active.nextPoll) return;
    if (active.deadline <= Date.now()) {
      this.pending = null; this.setStatus("配对码已过期"); this.tab?.display(); return;
    }
    this.polling = true;
    active.nextPoll = Date.now() + Math.max(active.interval, 5) * 1000;
    try {
      const state = await new LibraryClient(this.data.prefs.origin).poll(active.deviceCode, active.bearer);
      if (this.pending !== active || state.state === "pending") return;
      if (!state.scopes.includes("library:read") || !/^[0-9a-f]{32}$/u.test(state.accountKey)) throw new Error("网站返回的授权范围有误。");
      if (active.writesVault !== state.scopes.includes(vaultWriteScope)) throw new Error("网站返回的授权范围有误。");
      if (active.writesVault && this.accountKey !== state.accountKey) {
        this.cancelPair(); this.setStatus("请在网站登录已连接的账号，再申请笔记索引授权。"); return;
      }
      const secretId = this.secretId ?? "yjd-sync-" + crypto.randomUUID();
      this.app.secretStorage.setSecret(secretId, active.bearer);
      this.epoch++; this.indexEpoch++; this.indexDue = 0; this.indexExplicit = false;
      this.secretId = secretId; this.bearer = active.bearer; this.accountKey = state.accountKey; this.pending = null;
      this.canIndex = active.writesVault;
      this.saveBinding();
      this.loadIndexPrefs();
      this.index.enabled = false;
      this.saveIndexPrefs();
      this.setIndexStatus("笔记索引未开启");
      this.setStatus("配对完成"); this.tab?.display();
      if (this.data.prefs.enabled) void this.sync();
    } catch (error) {
      if (this.pending !== active) return;
      if (error instanceof SyncProblem && [401, 410].includes(error.status)) {
        this.pending = null; this.setStatus(error.message); this.tab?.display();
      } else {
        if (error instanceof SyncProblem && error.wait) active.nextPoll = Date.now() + error.wait * 1000;
        this.setStatus("等待网站确认，稍后继续查询");
      }
    } finally { this.polling = false; }
  }

  private saveBinding() {
    this.app.saveLocalStorage(vaultAuth, { origin: this.data.prefs.origin, secretId: this.secretId, accountKey: this.accountKey,
      scopes: this.canIndex ? ["library:read", vaultWriteScope] : ["library:read"] });
  }
  private get indexPrefsKey() {
    return this.accountKey ? "yjd-vault-index:" + this.data.prefs.origin + ":" + this.accountKey : null;
  }
  private loadIndexPrefs() {
    const key = this.indexPrefsKey;
    const local = key ? this.app.loadLocalStorage(key) as Partial<IndexPrefs> | null : null;
    const folders = Array.isArray(local?.folders) ? local.folders.filter(folder => typeof folder === "string" && safeFolder(folder, this.data.prefs.folder)).slice(0, folderLimit) : [];
    this.index = { enabled: this.canIndex && local?.enabled === true && folders.length > 0, folders };
    this.setIndexStatus(this.index.enabled ? "已选定笔记文件夹" : "笔记索引未开启");
  }
  private saveIndexPrefs() {
    const key = this.indexPrefsKey;
    if (key) this.app.saveLocalStorage(key, this.index);
  }
  private setIndexStatus(message: string) {
    this.indexStatus = message;
    this.tab?.updateStatus();
  }
  private indexChanged(path: string) {
    if (!this.index.enabled || !safeFolder(path, this.data.prefs.folder)) return;
    const { folders } = this.index;
    if (folderFor(path, folders, this.data.prefs.folder) || folders.some(folder => folder === path || folder.startsWith(path + "/"))) {
      this.indexEpoch++;
      this.indexDue = Date.now() + 2500;
    }
  }
  private scopedIndex(folders: string[], working: () => boolean) {
    return scanIndex(this.app, folders, this.data.prefs.folder, this.secretId! + ":" + this.accountKey, working);
  }
  async previewIndex(folders: string[]) {
    if (!this.canIndex || !this.bearer || !this.secretId || folders.length > folderLimit) return;
    const epoch = this.indexEpoch, working = () => epoch === this.indexEpoch && this.canIndex;
    try {
      const preview = await this.scopedIndex(folders, working);
      if (!working()) return;
      const modal = new Modal(this.app);
      modal.setTitle("确认更新笔记索引");
      modal.contentEl.createEl("p", { text: `已选择 ${preview.folders.length} 个文件夹，当前匹配 ${preview.notes.length} 条笔记。站点会接收标题、标签、短摘要、哈希标识及简短向量，供问 AI 参考。之后会自动更新所选范围。` });
      new Setting(modal.contentEl)
        .addButton(button => button.setButtonText("取消").onClick(() => modal.close()))
        .addButton(button => button.setButtonText("确认上传索引").setCta().onClick(() => {
          modal.close();
          if (!working()) return;
          this.indexEpoch++;
          this.index = { enabled: folders.length > 0, folders: [...folders] };
          this.saveIndexPrefs();
          this.tab?.display();
          void this.updateIndex(true);
        }));
      modal.open();
    } catch (error) { this.setIndexStatus(error instanceof Error ? error.message : "暂时无法预览笔记索引。"); }
  }
  async updateIndex(explicit = false) {
    const { bearer, canIndex, secretId } = this;
    if (!bearer || !canIndex || !secretId || (!explicit && !this.index.enabled)) return;
    if (this.indexBusy) { this.indexDue = Date.now() + 1000; this.indexExplicit ||= explicit; return; }
    this.indexBusy = true;
    const epoch = this.indexEpoch, working = () => epoch === this.indexEpoch && bearer === this.bearer;
    const api = new LibraryClient(this.data.prefs.origin, bearer);
    this.setIndexStatus("正在更新笔记索引");
    try {
      const index = await this.scopedIndex(this.index.folders, working);
      if (!working()) return;
      const current = await api.vaultStatus();
      if (!working()) return;
      const result = await api.uploadVault(index, current.revision);
      if (working()) this.setIndexStatus(`已更新 ${result.indexed} 条笔记索引`);
    } catch (error) {
      if (!working()) return;
      if (error instanceof SyncProblem && error.status === 401) {
        this.unlink(); this.setIndexStatus(error.message); return;
      }
      if (error instanceof SyncProblem && error.status === 403) {
        this.canIndex = false; this.index.enabled = false;
        this.saveBinding(); this.saveIndexPrefs(); this.tab?.display();
      }
      if (error instanceof SyncProblem && error.status === 409 && (explicit || this.index.enabled)) {
        this.indexDue = Date.now() + 2500; this.indexExplicit ||= explicit;
      }
      this.setIndexStatus(error instanceof Error ? error.message : "索引暂未更新，也可在网站清除已上传的索引。");
    } finally { this.indexBusy = false; }
  }
  async stopIndex() {
    const { bearer, canIndex } = this;
    if (!bearer || !canIndex) return true;
    this.indexEpoch++; this.indexDue = 0; this.indexExplicit = false;
    this.index.enabled = false; this.saveIndexPrefs();
    try {
      await new LibraryClient(this.data.prefs.origin, bearer).clearVault();
      if (this.bearer !== bearer) return true;
      this.canIndex = false; this.saveBinding();
      this.setIndexStatus("已停止并清除站点索引");
      this.tab?.display();
      return true;
    } catch {
      if (this.bearer === bearer) this.setIndexStatus("本机已停止上传。暂时无法清除站点索引，可在网站处理。");
      return false;
    }
  }
  async disconnect() {
    const bearer = this.bearer, cleared = await this.stopIndex();
    if (this.bearer !== bearer) return;
    this.unlink();
    if (!cleared) this.setStatus("本机已断开，可在网站清除已上传的索引。");
  }

  async sync(manual = false) {
    if (this.busy) { this.syncQueued = true; return; }
    const prefs = this.data.prefs, bearer = this.bearer;
    if (!bearer || !prefs.enabled) {
      if (manual) new Notice(bearer ? "请先开启与君读同步。" : "请先到「与君读」设置中连接设备。");
      return;
    }
    this.busy = true;
    const epoch = this.epoch;
    const working = () => this.epoch === epoch;
    this.setStatus("正在同步");
    try {
      const result = await syncVault({ root: prefs.folder, types: new Set(prefs.types), ledger: this.ledger, writer: writer(this.app.vault, working),
        api: new LibraryClient(prefs.origin, bearer), persist: () => this.persist(), working });
      if (working())
        this.setStatus(`更新 ${result.written} · 撤回 ${result.removed} · 已保护 ${result.protected}${result.more ? " · 可继续" : ""}`);
    } catch (error) {
      if (!working()) return;
      if (error instanceof SyncProblem && error.status === 401) this.unlink();
      this.setStatus(error instanceof SyncProblem ? error.message : "同步中断，已保留上次完成的位置。");
    } finally {
      this.busy = false;
      if (this.syncQueued) { this.syncQueued = false; void this.sync(); }
    }
  }

  restore() {
    const ledger = this.ledger, ids = Object.values(ledger.files).filter(file => file.status !== "active").map(file => file.id);
    if (!ids.length) { new Notice("当前没有需要恢复的文件。"); return; }
    const modal = new Modal(this.app);
    modal.setTitle("恢复已保护的文件");
    modal.contentEl.createEl("p", { text: `重新检查 ${ids.length} 个已移走、删除或冲突的文件，可以在当前目录恢复网站上仍有的内容。` });
    new Setting(modal.contentEl).addButton(button => button.setButtonText("确认恢复").setCta().onClick(async () => {
      if (!this.bearer || this.ledger !== ledger) { modal.close(); return; }
      this.epoch++; resumeDetached(ledger, ids);
      try { await this.persist(); modal.close(); await this.sync(true); }
      catch { this.setStatus("暂时无法保存恢复设置"); }
    }));
    modal.open();
  }
}

class SyncSettings extends PluginSettingTab {
  private line: HTMLElement | undefined;
  private indexLine: HTMLElement | undefined;
  constructor(app: App, private readonly plugin: YujunduSync) { super(app, plugin); }
  updateStatus() { this.line?.setText(this.plugin.status); this.indexLine?.setText(this.plugin.indexStatus); }

  display() {
    const { containerEl: container, plugin } = this;
    container.empty();
    this.indexLine = undefined;
    container.createEl("h2", { text: "与君读" });
    this.line = container.createEl("p", { text: plugin.status });
    const cfg = { ...plugin.data.prefs, types: [...plugin.data.prefs.types] };
    new Setting(container).setName("站点地址").addText(input => input.setValue(cfg.origin).onChange(value => { cfg.origin = value; }));
    new Setting(container).setName("同步目录").setDesc("Vault 内的相对路径。").addText(input => input.setValue(cfg.folder).onChange(value => { cfg.folder = value; }));
    new Setting(container).setName("设备名称").addText(input => input.setValue(cfg.deviceLabel).onChange(value => { cfg.deviceLabel = value; }));
    for (const type of fileKinds) new Setting(container).setName(fileLabels[type]).addToggle(input => input.setValue(cfg.types.includes(type)).onChange(checked => {
      cfg.types = checked ? fileKinds.filter(item => item === type || cfg.types.includes(item)) : cfg.types.filter(item => item !== type);
    }));
    new Setting(container).setName("开启同步").addToggle(input => input.setValue(cfg.enabled).onChange(value => { cfg.enabled = value; }));
    new Setting(container).setName("打开 Obsidian 时同步").addToggle(input => input.setValue(cfg.onStart).onChange(value => { cfg.onStart = value; }));
    new Setting(container).addButton(button => button.setButtonText("保存设置").setCta().onClick(async () => {
      try { await plugin.savePreferences(cfg); } catch (error) { plugin.setStatus(error instanceof Error ? error.message : "无法保存设置。"); }
    }));
    if (plugin.pending) {
      const code = container.createEl("p", { text: plugin.pending.userCode, cls: "yjd-code" });
      code.setAttribute("aria-label", "设备短码");
      const link = container.createEl("a", { text: "到网站确认设备", href: plugin.pending.verificationUri });
      link.target = "_blank"; link.rel = "noopener noreferrer";
      new Setting(container).addButton(button => button.setButtonText("取消配对").onClick(() => plugin.cancelPair()));
    } else if (plugin.bearer) {
      new Setting(container).addButton(button => button.setButtonText("立即同步").onClick(() => void plugin.sync(true)))
        .addButton(button => button.setButtonText("恢复文件").onClick(() => plugin.restore()))
        .addButton(button => button.setButtonText("断开本机连接").onClick(() => void plugin.disconnect()));
      const link = container.createEl("a", { text: "到网站管理设备", href: plugin.data.prefs.origin + "/account/integrations" });
      link.target = "_blank"; link.rel = "noopener noreferrer";
      this.vaultSettings(container);
    } else {
      new Setting(container).addButton(button => button.setButtonText("生成设备短码").setCta().onClick(() => void plugin.start()));
    }
  }

  private vaultSettings(container: HTMLElement) {
    const { plugin } = this;
    new Setting(container).setName("让问 AI 参考我的笔记").setHeading();
    this.indexLine = container.createEl("p", { text: plugin.indexStatus });
    if (!plugin.canIndex) {
      new Setting(container).setDesc("默认关闭。在网站授权后，还需在这里选定文件夹并确认上传索引。")
        .addButton(button => button.setButtonText("申请笔记索引授权").onClick(() => void plugin.start(true)));
      return;
    }
    let folders = [...plugin.index.folders];
    const list = container.createDiv();
    const show = () => {
      list.empty();
      for (const folder of folders) new Setting(list).setName(folder)
        .addButton(button => button.setButtonText("移除").setTooltip("移除 " + folder).onClick(() => {
          folders = folders.filter(item => item !== folder); show();
        }));
    };
    show();
    new Setting(container).setDesc("选定的文件夹包含子文件夹。每台设备最多 400 条笔记。")
      .addButton(button => button.setButtonText("选择允许的文件夹").onClick(() => {
        if (folders.length >= folderLimit) { new Notice("最多选择 20 个文件夹。"); return; }
        const available = indexFolders(this.app, plugin.data.prefs.folder).filter(folder => !folders.includes(folder.path));
        new IndexFolderPrompt(this.app, available, folder => { folders = [...folders, folder.path]; show(); }).open();
      }))
      .addButton(button => button.setButtonText("预览索引").setCta().onClick(() => void plugin.previewIndex(folders)));
    new Setting(container).addButton(button => button.setButtonText("停止并清除站点索引").onClick(() => {
      const modal = new Modal(this.app);
      modal.setTitle("停止并清除站点索引？");
      modal.contentEl.createEl("p", { text: "网站会清除这台设备上传的笔记索引，停止用它们回答。原笔记留在你的库中。" });
      new Setting(modal.contentEl).addButton(action => action.setButtonText("取消").onClick(() => modal.close()))
        .addButton(action => action.setButtonText("确认停止并清除").onClick(() => { modal.close(); void plugin.stopIndex(); }));
      modal.open();
    }));
  }
}

class IndexFolderPrompt extends FuzzySuggestModal<TFolder> {
  constructor(app: App, private readonly folders: TFolder[], private readonly pick: (folder: TFolder) => void) {
    super(app);
    this.setPlaceholder("选择允许读取的文件夹");
  }
  getItems() { return this.folders; }
  getItemText(folder: TFolder) { return folder.path; }
  onChooseItem(folder: TFolder) { this.pick(folder); }
}
