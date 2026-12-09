# chaos 套件容器镜像（2026-12-09，Orca chaos 线首轮）。
#
# 设计：deps 烤进镜像层（/opt/deps——npm ci 一次，6min 成本不进每轮），源码运行时
# 从挂载拷入 /work 并 symlink 到烤好的 node_modules；lockfile 哈希对不上时 runner
# 重建镜像（漂移闸）。工具面：iptables（netcut 注入）＋lsof/procps（进程探针）＋
# jq/curl（调试面）。基镜像与 CI 矩阵同族（node:22-bookworm-slim——deps 内存里
# 既有口径）。
FROM node:22-bookworm-slim

RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
    bash git lsof procps iptables jq curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# deps 层：先只 COPY lockfile 面（源码改动不破层缓存）。**构建上下文=relay/**
# （chaos-run.sh 传 $REPO_ROOT/relay——整仓上下文会把 cc-plugins/样本图等数百 MB
# 灌进 daemon；relay/.dockerignore 再排除 node_modules/data 等本地面）。
WORKDIR /opt/deps
COPY package.json package-lock.json /opt/deps/
RUN npm ci --ignore-scripts --no-audit --no-fund \
  && echo "$(sha256sum /opt/deps/package-lock.json | cut -d' ' -f1)" > /opt/deps/.lockfile-sha

WORKDIR /work
