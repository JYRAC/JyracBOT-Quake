# JyracBOT: NetBird（netstack）に参加して、OpenBao Agent がシークレットを環境変数に入れて起動する。
# 構成は rclone の Dockerfile と同じ（bao と netbird を同梱）。

# nbtcp: NetBird の SOCKS5 経由で、ブローカー（discord-secretless）へバイトをそのまま流す中継（OpenBao リポジトリの nbtcp と同じもの）
FROM golang:1.27-alpine AS nbtcp-build
WORKDIR /src
COPY openbao/nbtcp.go ./
RUN go mod init nbtcp && \
    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/nbtcp .

FROM alpine:3.25 AS tools
ARG NETBIRD_VERSION=0.81.5
ARG BAO_VERSION=2.7.3
RUN apk add --no-cache curl && \
    mkdir -p /out && \
    curl -fsSL -o /tmp/netbird.tar.gz \
      "https://github.com/netbirdio/netbird/releases/download/v${NETBIRD_VERSION}/netbird_${NETBIRD_VERSION}_linux_amd64.tar.gz" && \
    tar -xzf /tmp/netbird.tar.gz -C /out netbird && \
    curl -fsSL -o /tmp/bao.tar.gz \
      "https://github.com/openbao/openbao/releases/download/v${BAO_VERSION}/openbao_${BAO_VERSION}_linux_amd64.tar.gz" && \
    mkdir -p /tmp/bao-extract && \
    tar -xzf /tmp/bao.tar.gz -C /tmp/bao-extract && \
    mv /tmp/bao-extract/bao /out/bao && \
    chmod +x /out/netbird /out/bao

FROM node:26-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY --from=tools /out/netbird /usr/local/bin/netbird
COPY --from=tools /out/bao /usr/local/bin/bao
COPY --from=nbtcp-build /out/nbtcp /usr/local/bin/nbtcp
# 実行確認（ビルド時）
RUN /usr/local/bin/netbird version && /usr/local/bin/bao version

COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .

# OpenBao の NetBird 向け証明書、Agent の設定、起動スクリプト
COPY openbao/ca.crt /etc/openbao/ca.crt
COPY openbao/agent.hcl /etc/openbao/agent.hcl
COPY openbao/agent-proxy.hcl /etc/openbao/agent-proxy.hcl
COPY openbao/entrypoint.sh /entrypoint.sh
COPY openbao/netbird-up.sh /netbird-up.sh
RUN sed -i 's/\r$//' /entrypoint.sh /netbird-up.sh && chmod +x /entrypoint.sh /netbird-up.sh

EXPOSE 10000
ENTRYPOINT ["/entrypoint.sh"]
