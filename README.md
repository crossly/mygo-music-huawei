# mygo-music-huawei

华为音乐（Huawei Music）的 [MyGo Music](https://github.com/egoist/mygo-music) / [Molly Music（茉莉音乐）](https://github.com/crossly/molly-music) 插件。纯 JavaScript 实现、**零外部依赖**、无需任何本地二进制工具。

## 功能特性

- **无缝 OAuth2 PKCE 登录**：在 Molly Music 中通过内置 ArkWeb 自动拦截 `hms://redirect_uri` 回调完成一键登录；在未支持 `redirectPrefix` 的桌面端宿主上自动降级为手动回调链接/会话配置。
- **全量搜索（免登录可用）**：支持歌曲、专辑、歌手、公开歌单四类搜索与分页加载。
- **专辑与歌手主页（免登录可用）**：完整曲目列表、发行日期、高清封面与歌手热门作品/专辑。
- **逐字卡拉 OK 歌词（免登录可用）**：同时解析华为 `.hmrc` 逐字时间轴歌词与普通 `.lrc` 歌词，自动分离粤语注音与外语中文翻译，完美适配逐字卡拉 OK 与舞台特效。
- **收藏与歌单管理**：同步红心收藏（`liked` / `isLiked` / `like`）、自建歌单与收藏歌单、支持新建/删除自建歌单、向歌单增删歌曲及收藏/取消收藏公开歌单。
- **播放与音质**：支持标准（MP3 128k）、高品（MP3 320k · VIP）、无损（16bit FLAC · VIP），以及可选插件档位 **Hi-Res 高解析（24bit FLAC · 超级VIP）** 与 **空间音频（Audio Vivid `av3a` MP4 · 超级VIP，建议鸿蒙端开启）**，自动识别完整音频与试听片段并逐级回退。
- **播放历史与电台漫游**：同步最近播放与听歌上报，提供基于相似曲目（`similarTracks`）的私人漫游与多流派电台。

## 安装方式

### 在 Molly Music（鸿蒙 NEXT）中安装
1. 打开 **Molly Music** → **插件** → **社区商店**，搜索 `huawei` 或 `mygo-music-huawei` 直接安装。
2. 或在插件页点击「从 GitHub 安装」，输入 `crossly/mygo-music-huawei`。

### 在 MyGo Music（桌面端）中安装
1. 在插件设置中输入 `crossly/mygo-music-huawei` 安装。
2. 若当前宿主版本暂未支持 `webSignIn` 的 `redirectPrefix` 自动拦截，点击登录后会打开浏览器完成授权，将跳转后的 `hms://redirect_uri?code=...` 完整链接粘贴到插件设置「手动回调链接 / 会话凭据」中并再次点击登录即可。

## 权限说明

本插件仅声明最小必要的网络白名单，无任何进程执行权限：

- `oauth-login.platform.hicloud.com` / `oauth-login.cloud.huawei.com`：华为账号 OAuth2 PKCE 授权与令牌交换
- `api-drcn.music.dbankcloud.cn`：华为音乐内容、歌单、播放与会员接口
- `api-drcn.music.hicloud.com`：同一套接口的备用前置域名（主域返回 `990000` 时兜底）
- `*.dbankcdn.cn` / `*.tingmall.com` / `*.kuke.com`：音频流、专辑封面与歌词 CDN

## 开发与测试

```bash
npm test
```

## 致谢

- [egoist/mygo-music](https://github.com/egoist/mygo-music) — 插件标准规范与原项目
- [talongao/tinglan](https://github.com/talongao/tinglan)、[YuriLin1028/LxMine](https://github.com/YuriLin1028/LxMine)、[IFtiger-hu-hub/future-music-player](https://github.com/IFtiger-hu-hub/future-music-player) — 华为音乐开放协议与 `.hmrc` 格式研究参考

## License

MIT
