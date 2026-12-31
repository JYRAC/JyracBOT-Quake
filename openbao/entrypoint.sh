#!/bin/sh
# 通信量対策: NetBird の P2P 接続を試さず、中継だけにする
export NB_FORCE_RELAY=true

# 起動の流れ（rclone の entrypoint.sh を、Bot 向けに簡略にしたもの）
#   1. 使い捨ての NB_SETUP_KEY で、NetBird（netstack）に参加する（netbird-up.sh）
#   2. OPENBAO_WRAPPED_TOKEN を unwrap して、OpenBao のトークンを受け取る（1回しか使えない）
#   3. OpenBao Agent が、KV のシークレットを環境変数に入れて、Bot（node index.js）を起動する
#      （別に、Transit 署名の口だけを受け持つ Agent も、背景で起動する）
#
# 必要な環境変数:
#   OPENBAO_WRAPPED_TOKEN   Actions が、デプロイのたびに作って、Render に入れる（使い切り）
#   NB_SETUP_KEY            同上（NetBird の使い捨てキー）
#   OPENBAO_NB_ADDR         OpenBao の NetBird 側の宛先。例 https://100.125.124.43:8210（IP 指定）
#   OPENBAO_NB_SERVER_NAME  任意。既定 openbao.netbird.cloud
set -e
umask 077

if [ -z "${OPENBAO_WRAPPED_TOKEN:-}" ]; then
  echo "OPENBAO_WRAPPED_TOKEN is not set" >&2
  exit 1
fi

NB_ADDR="${OPENBAO_NB_ADDR:-}"
NB_SNI="${OPENBAO_NB_SERVER_NAME:-openbao.netbird.cloud}"

if [ -z "$NB_ADDR" ] || [ -z "${NB_SETUP_KEY:-}" ]; then
  echo "NB: OPENBAO_NB_ADDR か NB_SETUP_KEY がありません（デプロイのワークフローが、キーを作れたかを確認）" >&2
  exit 1
fi

# 1. NetBird に参加
if ! /netbird-up.sh; then
  echo "NB: NetBird に接続できませんでした（NetBird のポリシー、OpenBao の起動、setup key を確認）" >&2
  exit 1
fi
# キーは、もう使わない（Bot の環境に残さない）
unset NB_SETUP_KEY

# OpenBao へは、NetBird の SOCKS5（127.0.0.1:1080）に通し、ピン留めした証明書で、この名前を確認する。
export BAO_CLIENT_TIMEOUT=30s
export HTTPS_PROXY=socks5://127.0.0.1:1080 https_proxy=socks5://127.0.0.1:1080
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
export BAO_CACERT=/etc/openbao/ca.crt
export BAO_TLS_SERVER_NAME="$NB_SNI"
export BAO_ADDR="$NB_ADDR"

# 2. unwrap（使い切り。TTL を過ぎていたり、すでに使われていたりすると失敗する）
REAL_TOKEN=$(bao unwrap -field=token "$OPENBAO_WRAPPED_TOKEN" 2>/tmp/unwrap.err) || REAL_TOKEN=""
if [ -z "$REAL_TOKEN" ]; then
  echo "OpenBao: unwrap に失敗しました（期限切れ、または使用済み。Actions から、デプロイし直してください）" >&2
  echo "unwrap failed: $(tail -n 3 /tmp/unwrap.err | tr '\n' ' ')" >&2
  exit 1
fi
printf '%s' "$REAL_TOKEN" > /tmp/vault-token
unset REAL_TOKEN OPENBAO_WRAPPED_TOKEN

# 2.5 Discord へは、ブローカー（discord-secretless）経由で出る。本物のトークンはブローカーだけが持つ。
#   ・名前 discord-broker.netbird.cloud を /etc/hosts で 127.0.0.1 に向け、nbtcp が 127.0.0.1:443 で受けて、
#     NetBird の SOCKS5 経由でブローカーの固定ピア（BROKER_NB_ADDR）へ、バイトをそのまま流す。
#     TLS は終わらせない（discord.js が、名前とピン留めした CA で、ブローカーの証明書を検証する）。
#   ・DISCORD_TOKEN は、Actions が transit で署名した資格情報（sdc1.…）。ブローカーは、これで Bot を特定する。
BROKER_HOST="${BROKER_HOSTNAME:-discord-broker.netbird.cloud}"
BROKER_ADDR="${BROKER_NB_ADDR:-}"
if [ -z "$BROKER_ADDR" ]; then
  echo "BROKER: BROKER_NB_ADDR がありません（ブローカーの固定ピアの IPv4:8210。render.yaml）" >&2
  exit 1
fi
case "${DISCORD_TOKEN:-}" in
  sdc1.*) echo "BROKER_AUTH=signed-credential" ;;
  *)
    echo "BROKER: DISCORD_TOKEN が資格情報（sdc1.…）ではありません。Actions（deploy-secrets.yml）からデプロイし直してください" >&2
    exit 1
    ;;
esac
if ! grep -q "[[:space:]]$BROKER_HOST\$" /etc/hosts 2>/dev/null; then
  if ! echo "127.0.0.1 $BROKER_HOST" >> /etc/hosts 2>/dev/null; then
    echo "BROKER: /etc/hosts に書けませんでした。Bot はブローカーへつながりません" >&2
    exit 1
  fi
fi
export NBTCP_TARGET="$BROKER_ADDR" NBTCP_TLS_NAME="$BROKER_HOST" NBTCP_TAG="NB-TCP(broker)" NBTCP_LISTEN=127.0.0.1:443
(
  while :; do
    nbtcp || true
    echo "BROKER: nbtcp が終了しました。2秒後に再起動します" >&2
    sleep 2
  done
) &
nbtcp --wait-listen || echo "BROKER: nbtcp の待ち受けを確認できませんでした" >&2
# 届くか（TLS 1.3・証明書の名前・CA）を、変わったときだけログに出す。起動は止めない（discord.js は再接続する）。
(
  prev=""
  while :; do
    if NB_CHECK_SEC=20 nbtcp --check >/dev/null 2>&1; then now=ok; else now=ng; fi
    if [ "$now" != "$prev" ]; then echo "BROKER: ブローカーへの到達 = $now"; prev=$now; fi
    sleep 60
  done
) &
# Bot（Agent の exec 先）に引き継がれる。env -u では消さない。
export DISCORD_API_BASE="https://$BROKER_HOST/api"
export NODE_EXTRA_CA_CERTS=/etc/openbao/ca.crt

# 3. Agent の設定: vault ブロック（接続先、証明書）を作って、agent.hcl の前に付ける
{
  echo 'vault {'
  echo "  address = \"$BAO_ADDR\""
  echo '  ca_cert         = "/etc/openbao/ca.crt"'
  echo "  tls_server_name = \"$NB_SNI\""
  echo '}'
  echo
} > /tmp/vault.hcl
cat /tmp/vault.hcl /etc/openbao/agent.hcl > /tmp/agent.hcl

# 4. Transit 署名の口（127.0.0.1:8200）だけを受け持つ、2 つ目の Agent（api_proxy。env_template とは同居できない）。
#    Bot は、トークンも NetBird も意識せずに、ここ経由で署名だけを呼ぶ（Worker への認証に使う）。
cat /tmp/vault.hcl /etc/openbao/agent-proxy.hcl > /tmp/agent-proxy.hcl
bao agent -config=/tmp/agent-proxy.hcl 2>&1 | awk '{ print "[bao-proxy] " $0; fflush() }' &

echo "OPENBAO_VIA=netbird addr=$BAO_ADDR"
exec bao agent -config=/tmp/agent.hcl
