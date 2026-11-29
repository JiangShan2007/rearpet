# 发布流程

## 硬规则：发布前必须问本人

任何"对外发布"动作之前，**必须先问一句「要不要发」**，得到明确的「发」之后才动手。

需要问的动作：

- `git tag vX.Y.Z`
- `gh release create ...`
- 修改已发布 release 的标题 / 说明 / 附件
- 把 Release 标成 Latest

不需要问的动作（这是内部备份，不是对外承诺）：

- `git add` / `git commit` / `git push`
- 改文档、改代码、重新构建 APK（留在本地）
- 写好 release notes 放在 `docs/` 里，等指令

## 为什么有这条

在没有逐次确认的情况下发过版本。本人明确要求：**以后每次都要先问，不明确说发就先别动。**

`git push` 和 `gh release create` 的区别很关键：
前者只是把代码存到远端（可回滚、不当真），后者是**对外承诺了一个版本号**，
下载的人会以它为准，事后改内容比重新发一版更麻烦。

## 发版清单

确认要发之后：

1. `app/AndroidManifest.xml` 里的 `versionCode` +1、`versionName` 更新
2. `CHANGELOG.md` 加一节
3. `docs/RELEASE-NOTES-vX.Y.Z.md` 写清楚改了什么、踩了什么坑
4. `build.ps1` 构建（注意用**手机上那个 keystore**，换 key 会导致无法覆盖安装）
5. 真机验证（至少：装上、功能跑通、状态切换正常）
6. 本人明确说"发" → `gh release create`
7. 发完确认 `isLatest` 和附件大小

## 素材许可（每次发版都要带）

角色美术是 **CC BY-NC-SA 4.0**（上善无形 / ZipZipPipe / 这个刀子真甜）。
每次发版的 release notes 都必须保留这一段，不能省略：

- 必须署名
- 不得商用
- 修改后须以相同协议共享

代码部分是 MIT，两者范围分界见 `LICENSE-ASSETS` 和 `docs/ASSETS.md`。
