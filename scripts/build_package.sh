#!/bin/bash
# 整理依赖并打包 (Clean dependencies and package)
#
# 使用此脚本可以确保下载所有完整的生产和开发依赖，然后使用 vsce 将插件及其依赖打包成 .vsix 文件。
# Use this script to ensure all production and development dependencies are downloaded properly,
# then use vsce to package the extension and its dependencies into a .vsix file.

echo "==============================================="
echo "开始打包当前项目所有依赖 / Starting to package project dependencies"
echo "==============================================="

# 清除缓存，保证环境一致性 / Clear cache to ensure consistency
if [ -d "node_modules" ]; then
    echo "清理历史依赖... / Cleaning old node_modules..."
    rm -rf node_modules
fi

echo "安装项目依赖... / Installing dependencies..."
npm install

echo "编译源代码... / Compiling source code..."
npm run compile

echo "打包插件... / Packaging extension..."
# 打包时会自动将 package.json 中 dependencies 指定的生产环境依赖一起封装进去
# This naturally packages all production dependencies assigned in package.json
npx vsce package

echo "打包完成！生成的 .vsix 文件即包含了所有的生产依赖环境。"
echo "Packaging complete! The built .vsix file contains all dependencies."
