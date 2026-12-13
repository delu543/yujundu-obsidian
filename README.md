<a id="与君读--obsidian-同步"></a>

# <picture><img src="docs/art/cover.svg" width="100%" alt="与君读 · Obsidian 同步"></picture>

把与君读的划线、想法、概念卡和跨书关联同步到 Obsidian 资料库。

**桌面版 1.12.7 及以上**　·　与君读知识库 v1 接口

[安装](#安装)　·　[连接与同步](#连接与同步)　·　[文件和凭证](#文件和凭证)　·　[更新记录](CHANGELOG.md)

## 安装

1. 安装并启用社区插件 [BRAT](https://github.com/TfTHacker/obsidian42-brat)。在 BRAT 设置中选择 **Add beta plugin**，填入 `delu543/yujundu-obsidian`，再选已发布的版本。
2. 启用社区插件「与君读」。也可以从 [GitHub Releases](https://github.com/delu543/yujundu-obsidian/releases) 下载 `main.js`、`manifest.json` 和 `styles.css`，将三份文件放到当前库的 `.obsidian/plugins/yujundu-sync/` 后启用。
3. 在插件设置选择同步目录、资料类型，以及是否打开 Obsidian 时同步，然后保存设置。

## 连接与同步

1. 在插件里生成设备短码。
2. 登录对应站点，打开「我的 → 连接 Obsidian」，输入短码。
3. 核对设备名称和读取范围，点击「授权这个设备」。首次连接会下载所选资料。

以后可以在插件设置或命令面板运行「立即同步阅读记录」。

默认站点是 `https://read.dream-maker.xyz`，连接需要站点启用知识库 v1。插件首发时该接口已在本地网站和隔离的 Obsidian 桌面库验证，正式站点的启用随网站版本发布。自托管填写站点的 HTTPS 根地址，本机测试可填写 HTTP 环回地址。

## 可选笔记索引

0.2.0 增加反向笔记索引，要求站点支持 `vault:write` 授权。它默认关闭。先在插件中申请并在网站确认，再在插件选择允许的文件夹、预览并确认上传。站点会接收所选 Markdown 的标题、标签、截短的摘要、本地生成的简短向量及同步用的哈希标识。文件路径、附件和完整原稿留在设备上。

你可以更新所选目录，也可以在插件停止并清除这台设备上传的索引，或在网站「连接 Obsidian」停止并清除全账号索引。断网时可以先停止本机上传，再到网站清除已上传的索引。网站撤销授权后，旧设备的待重试内容无法恢复已清除的索引。

## 文件和凭证

- 同步只更新 Markdown 中 `%% 与君读:开始 %%` 和 `%% 与君读:结束 %%` 之间的生成内容。可在标记之外写自己的笔记。网站撤回资料后，生成区会标为撤回。
- 插件会记住手动移走、删除及文件名冲突。要恢复请在插件设置打开「恢复文件」，查看数量后确认。同一账号重新配对会沿用当前目录的文件记录，换账号时使用各自的同步记录。
- 插件读取你在网站明确授权的个人知识库。它按选定类型将资料写入本地，使用 Obsidian 的本机加密凭证存储。插件设置中的站点、文件路径和同步位置会随库配置保存。
- 「断开本机连接」会清除该库中保存的凭证，已下载的文件可继续阅读。要吊销设备的网站授权，在与君读的「连接 Obsidian」页面解除该设备。

## 开发

[插件入口](src/main.ts) · [同步逻辑](src/vault/vault-sync.ts) · [协议](src/api/protocol.ts) · [版本清单](manifest.json)

使用 Node.js 24。在仓库根目录运行 `npm ci`、`npm run build`。构建在 `dist/` 生成 `main.js`、`manifest.json`、`styles.css`。将这三项打包为版本相同的 GitHub Release 资产供 BRAT 使用。

本仓库使用 [MIT 许可证](LICENSE)。

---

[Jasper Project · 全部公开项目](https://github.com/delu543/jasper-projects#readme)
