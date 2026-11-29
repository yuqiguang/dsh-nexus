# 本地静态项目通过 SSH 发布

此示例在电脑上用 Node.js 构建静态页面，通过 Nexus 调用本机 OpenSSH `ssh`、`scp` 上传明确产物。Linux 服务器需支持 SSH 文件上传，提供 `sha256sum`、`curl`，以及已将应用目录下 `public/` 配置为网站根目录的 HTTP 服务。DSH 和 Nexus 运行在电脑上。

复制此目录到自己的项目位置，先运行 `node scripts/setup.mjs` 准备 Git 忽略规则，再初始化 Git 或加入已有仓库。GitHub 安装包中提供的是 `gitignore.template`，此命令创建 `.gitignore`，已有文件会保留。

在这个项目目录中完成编码任务，独立检查填写 `node scripts/check.mjs`。在任务页添加部署目标，参考 `target.example.json` 填写服务器别名、用户、目录与实际网站地址。认证使用本机 SSH 配置，首次连接的主机身份按正常 SSH 流程核对。

点击“准备发布预览”，Nexus 执行构建和产物检查、记录文件摘要并核对当前线上版本。查看目标、版本和命令后点击“发布这个预览”。上传使用独立版本目录，摘要通过后执行项目脚本、切换 `current`、更新 `public/` 并请求 HTTP 健康检查。第二次发布后可以回退到上一应用版本，再次检查 HTTP 返回内容。

`scripts/remote/start.sh` 更新已有静态站点的文件；运行 HTTP 服务及其凭据由服务器自身管理。此示例没有数据库迁移。连接中断后先用“核对线上状态”，基于远端步骤记录处理恢复。
