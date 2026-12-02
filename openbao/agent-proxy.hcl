# Transit の署名だけを Bot に使わせるための Agent（api_proxy のみ。vault ブロックは、entrypoint.sh が前に付ける）。
# Bot は、http://127.0.0.1:8200 に、トークンなしで、/v1/transit/sign/jyrac-bot-link と /v1/transit/sign/gate-grant を呼ぶ。
# Agent が、自動で、トークンを付けて OpenBao に転送する（トークンの権限は、OpenBao のポリシー jyrac-bot で、KV の読み取りと、この 2 つの署名だけ）。
# gate-grant は /ip-allow のリンク用（utils/gateAllow.js）。jyrac-bot-link とは別の鍵にして、用途を分けている。
auto_auth {
  method {
    type = "token_file"
    config = {
      token_file_path = "/tmp/vault-token"
    }
  }
}

api_proxy {
  use_auto_auth_token = "force"
}

listener "tcp" {
  address     = "127.0.0.1:8200"
  tls_disable = true
}
