# vault ブロック（接続先、証明書）は、entrypoint.sh が作って、この前に付ける。
#
# KV: kv/secrets/jyrac-quake/config（キーは小文字。環境変数名は、大文字）
# error_on_missing_key = true: KV にキーが無いとき、"<no value>" という文字列を渡さず、Agent を止める。
#   → KV から、キーを減らすときは、先に、ここ（と再デプロイ）から外すこと。順番を逆にすると、Bot が起動しない。

auto_auth {
  method {
    type = "token_file"
    config = {
      token_file_path = "/tmp/vault-token"
    }
  }
}

# ---- Bot の秘密 ----
# DISCORD_TOKEN は、ここでは渡さない。本物のトークンはブローカー（discord-secretless）だけが持ち、
# Bot には、OpenBao の transit で署名した資格情報（sdc1.…）を、Actions が Render の環境変数として渡す（entrypoint.sh が確認する）。

env_template "FIREBASE_SERVICE_ACCOUNT" {
  contents = "{{ with secret \"kv/data/secrets/jyrac-quake/config\" }}{{ .Data.data.firebase_service_account }}{{ end }}"
  error_on_missing_key = true
}

env_template "GEOAPIFY_API_KEY" {
  contents = "{{ with secret \"kv/data/secrets/jyrac-quake/config\" }}{{ .Data.data.geoapify_api_key }}{{ end }}"
  error_on_missing_key = true
}

# 注意: api_proxy は、env_template と同じ Agent には書けない（設定エラーになる）。
# Bot が使う Transit 署名の口は、別の Agent（openbao/agent-proxy.hcl。entrypoint.sh が起動）が受け持つ。

# Bot は、env -u を通して起動する。Agent が OpenBao に出るための設定（SOCKS5 のプロキシ、BAO_*）を、
# Bot に渡さないため。渡すと、Discord や Gemini などへの通信まで、NetBird の SOCKS5 に流れて、失敗する。
#
# 注意: 子プロセス（node）が終了すると、Agent も、その終了コードで終了する（再起動はしない）。
#   → コンテナが落ちる。Render が同じ環境変数で再起動しても、wrapped token は使用済みなので、起動できない。
#   → 外部の watchdog（.github/workflows/watchdog.yml）が /health を見て、deploy-secrets.yml を起動して、直す。
exec {
  command = [
    "/usr/bin/env",
    "-u", "HTTPS_PROXY", "-u", "HTTP_PROXY", "-u", "NO_PROXY",
    "-u", "https_proxy", "-u", "http_proxy", "-u", "no_proxy",
    "-u", "BAO_ADDR", "-u", "BAO_CACERT", "-u", "BAO_TLS_SERVER_NAME", "-u", "BAO_CLIENT_TIMEOUT",
    "node", "index.js"
  ]
  restart_on_secret_changes = "always"
}
