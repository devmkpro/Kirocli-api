# Kiro API

API privada para automações de desenvolvimento de software em um VPS Linux. Cada perfil usa a conta e o catálogo do Kiro CLI. O cliente escolhe o modelo por ID e pode retomar uma conversa após o serviço reiniciar.

O CodeBrain consulta o catálogo com `kiro-cli chat --list-models --format json` e usa ACP no chat interativo. Esta API mantém a consulta de catálogo e executa os turnos com o modo headless oficial do CLI. Use os endpoints em fluxos internos de desenvolvimento, como análise de código fornecido na requisição, revisão e CI. Para integrar um editor interativo, o Kiro fornece ACP. A política de assinatura do Kiro descreve os usos permitidos na [FAQ](https://kiro.dev/faq/). Veja também [modo headless](https://kiro.dev/docs/cli/headless/) e [ACP](https://kiro.dev/docs/cli/acp/).

## Configurar

Requer Linux, Node.js 22+ e Kiro CLI 3.11+. Instale o CLI com a [distribuição oficial](https://kiro.dev/downloads/) e confirme a versão com `kiro-cli --version`. O serviço Node usa apenas a biblioteca padrão.

Use `profiles.example.json` como base para `profiles.json` e mantenha só os perfis que deseja ativar. Defina um token de acesso distinto para cada perfil. Para gerar um token, use `openssl rand -hex 32`. O nome em `tokenEnv` indica onde o serviço deve buscar esse token. Use uma conta por perfil. Para trocar de identidade, crie um perfil próprio para a outra conta ou execute `DELETE /v1/auth` e entre com outro login.

| Opção na tela do Kiro | `method` | Campos |
| --- | --- | --- |
| Google | `google` | Nenhum. |
| GitHub | `github` | Nenhum. |
| Builder ID | `builder-id` | Nenhum. |
| Your organization: AWS IAM Identity Center | `identity-center` | `startUrl` e `region`. Aceita qualquer URL inicial do portal, inclusive um alias personalizado (`https://minha-empresa.awsapps.com/start`) e GovCloud (`https://start.us-gov-home.awsapps.com/directory/d-…`, com `us-gov-west-1`). A região é a da instância do Identity Center e pode ser diferente da região do VPS. |
| Your organization: provedor externo pela URL do Kiro | `kiro-sso` | `startUrl` no formato `https://kiro.dev/start/K-…`. A região vem na própria URL. |
| Your organization: provedor externo pelo e-mail (Okta, Microsoft Entra ID) | `external-idp` | `email` de trabalho. `region` é opcional. `portalUrl` é opcional e aponta para um portal de login personalizado (`KIRO_AUTH_PORTAL_URL`). Nesse caso, informe `region`, a menos que o administrador já a tenha configurado. Requer Kiro CLI 3.11.0+ e login por dispositivo habilitado no app Kiro do provedor. |
| Chave de API do Kiro | `api-key` | `keyEnv` com o nome da variável. Só em `profiles.json`. Depende de um plano que ofereça chaves e da política da organização. |

A página de login de um provedor externo vem do próprio provedor. A API mostra links de AWS, Kiro, GitHub, Google, Microsoft, Okta, OneLogin, Ping e Auth0. Para um domínio próprio, liste os hosts em `deviceHosts` no perfil, por exemplo `["sso.minha-empresa.com"]`. O host de `portalUrl` já fica liberado.

O CLI executa a autenticação e guarda as credenciais no diretório de estado do perfil. A senha e o nome de usuário são informados na página do provedor. O código de dispositivo vale até a conclusão, cancelamento ou expiração do login. Consulte os métodos na [documentação de autenticação](https://kiro.dev/docs/getting-started/authentication/).

### Escolher o login na requisição

`POST /v1/auth/device` sem corpo usa o login configurado no perfil. Para entrar com outro método ou outra URL, por exemplo uma conta AWS com link personalizado, envie o JSON com os mesmos campos em snake_case: `method`, `start_url`, `region`, `email` e `portal_url`.

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/auth/device \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  --data '{"method":"identity-center","start_url":"https://minha-empresa.awsapps.com/start","region":"us-east-1"}'
```

Se o perfil já estiver conectado, a tentativa termina com `already_signed_in`. Execute `DELETE /v1/auth` antes. Outros erros possíveis em `GET /v1/auth/device` são `organization_not_found`, `device_login_not_supported` e `no_profile_available`. `GET /v1/auth` informa `account_type`, `start_url` e `region` da conta conectada, quando o CLI os fornece.

Para executar localmente em Linux ou WSL, exporte as variáveis dos perfis e execute `npm start`. O endereço padrão é `127.0.0.1:8080`. Use `npm test` no Linux para executar os testes HTTP com um CLI simulado.

### Windows com WSL

Veja [como iniciar e parar a API](docs/COMO-RODAR.md) e importe a [coleção do Postman](docs/Kiro%20API.postman_collection.json).

### Docker e Compose

A imagem inclui Node.js 22 e o Kiro CLI na versão de `KIRO_CLI_VERSION` (padrão 3.11.1). O serviço roda como usuário sem privilégios, com sistema de arquivos somente leitura, sem capabilities e publicado só em `127.0.0.1`.

1. Crie `profiles.json` a partir de `profiles.example.json`.
2. Copie `env.example` para `.env` e preencha um token por perfil, com o nome definido em `tokenEnv`. Gere cada token com `openssl rand -hex 32`. O `.env` não entra no git.
3. Execute `docker compose up -d --build` e confira com `curl -fsS http://127.0.0.1:8080/healthz`.

Os logins, as conversas e as sessões ficam no volume `kiro-api-state`, montado em `/data`. Por isso, um `docker compose down` mantém os logins e `docker compose down -v` apaga tudo. Esse volume é separado do estado do WSL e do systemd, e cada perfil precisa entrar de novo pelo `POST /v1/auth/device`. Use uma instância da API por volume. Para outra porta no host, defina `KIRO_API_HOST_PORT` no `.env`. Para atualizar o CLI, mude `KIRO_CLI_VERSION` e rode `docker compose build`.

Sem compose: `docker build -t kiro-api:local .` e depois `docker run -d --init --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges -p 127.0.0.1:8080:8080 --env-file .env -v kiro-api-state:/data -v "$PWD/profiles.json:/config/profiles.json:ro" kiro-api:local`.

O contêiner usa `KIRO_API_HOST=0.0.0.0` para receber conexões da porta publicada. Fora do Docker, o padrão continua `127.0.0.1`. Diferente da unidade systemd, o Docker não bloqueia o endereço de metadados da instância. Numa EC2, exija IMDSv2 com limite de saltos 1 para que o contêiner não alcance as credenciais da instância.

## API

Passe `Authorization: Bearer $TOKEN` nas rotas `/v1/*`. O token identifica o perfil. Use `Content-Type: application/json` ao enviar um turno.

| Método e caminho | Resultado |
| --- | --- |
| `GET /healthz` | Verifica se o processo HTTP está online. |
| `GET /v1/auth` | Consulta o estado de login pelo CLI. `credential` indica `stored_login` ou `api_key`. Em perfil `api-key`, `warning: stored_login_overrides_api_key` avisa que um login salvo tem prioridade sobre a chave. |
| `POST /v1/auth/device` | Inicia o login no dispositivo. Sem corpo, usa o login do perfil. Com corpo JSON, usa o método e a URL enviados (veja [Escolher o login na requisição](#escolher-o-login-na-requisição)). |
| `GET /v1/auth/device` | Consulta o progresso. Se disponíveis, retorna `verification_url` e `user_code`. Abra a página e conclua o login. |
| `DELETE /v1/auth/device` | Cancela uma tentativa de login em andamento. |
| `DELETE /v1/auth` | Encerra a sessão de login desse perfil para permitir nova autenticação. |
| `GET /v1/models` | Lista os modelos disponíveis no catálogo do perfil e informa o padrão, quando disponível. |
| `POST /v1/runs` | Executa um turno e retorna `text`, `session_id`, `model`, `stop_reason` e `truncated`. Aceita `effort` opcional: `low`, `medium`, `high`, `xhigh` ou `max`. |
| `GET /v1/sessions` | Lista as sessões do perfil, da mais recente para a mais antiga, com `model`, `created_at` e `updated_at`. |
| `DELETE /v1/sessions/{session_id}` | Apaga a conversa no Kiro CLI e o registro local. Não pode ser desfeito. |
| `GET /v1/status` | Retorna a versão do Kiro CLI, se o perfil está ocupado, as operações ativas, `max_concurrency` e `turn_timeout_ms`. |

```bash
curl -sS http://127.0.0.1:8080/v1/models \
  -H "Authorization: Bearer $TOKEN"

curl -sS http://127.0.0.1:8080/v1/runs \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"model":"auto","prompt":"Revise este trecho de código e explique o possível erro: ..."}'
```

Envie o `session_id` devolvido no próximo turno para retomar a conversa. O campo `model` é opcional e permite trocar o modelo da sessão. O campo `effort` define o esforço de raciocínio só daquele turno, e os níveis aceitos dependem do modelo. Cada perfil admite uma operação por vez. Perfis distintos podem executar em paralelo. Um perfil ocupado ou um limite do Kiro retorna HTTP 429 com um código de erro específico. Os modelos e os créditos são determinados pela conta. Cada chamada usa o perfil identificado pelo token durante toda a execução.

Para receber a resposta enquanto ela é gerada, envie `Accept: text/event-stream` no mesmo `POST /v1/runs`. Os eventos `progress` indicam que o turno está ativo, `text_delta` entrega trechos da resposta e `done` devolve o resultado final com `session_id`. Se a execução falhar depois do início do stream, o último evento é `error`. Sem esse cabeçalho, o endpoint continua devolvendo o JSON completo.

O agente de automação aceita texto e roda sem ferramentas, MCP, Powers ou diretório de projeto fornecido pelo cliente. O serviço não encaminha a saída bruta do CLI. As conversas nativas ficam gravadas no diretório de estado do perfil. Trate esse diretório como dado privado.

Códigos de erro específicos do turno: `prompt_too_large` (HTTP 413) quando o prompt não cabe na janela de contexto do modelo, `kiro_agent_unavailable` (HTTP 502) quando o CLI sai com código 4 e `kiro_interrupted` (HTTP 502) quando o CLI encerra o turno com um registro de interrupção.

Na inicialização, o serviço exige Kiro CLI 3.11.0 ou mais recente e grava nas configurações de cada perfil `chat.enableKnowledge`, `chat.enableCodeIntelligence`, `chat.enableAutoBackground` e `chat.enableWorkflows` como `false`. Cada execução recebe `KIRO_HOME` próprio, `KIRO_LOG_LEVEL=error` e `KIRO_HEADLESS_WORKFLOW_TIMEOUT_SECS` e `KIRO_HEADLESS_JOB_TIMEOUT_SECS` iguais ao prazo do turno.

## VPS ou EC2

1. Instale Node.js e Kiro CLI. Crie o usuário de serviço `kiro-api`, sem acesso de login.
2. Copie `server.mjs` e `kiro.mjs` para `/opt/kiro-api` e mantenha esses arquivos sob controle do administrador. Ajuste os caminhos de Node e do CLI na unidade se a instalação usar outros caminhos.
3. Copie a configuração dos perfis para `/etc/kiro-api/profiles.json`. Crie `/etc/kiro-api/kiro-api.env` com os tokens do gateway e, se usadas, as chaves Kiro. Use permissão `0600` e mantenha os segredos fora do repositório.
4. Instale [a unidade systemd](deploy/kiro-api.service) com `sudo install -m 0644 deploy/kiro-api.service /etc/systemd/system/kiro-api.service`, execute `sudo systemctl daemon-reload` e `sudo systemctl enable --now kiro-api`.
5. Verifique `/healthz`, depois `/v1/auth` e `/v1/models` com o token de cada conta. Use um túnel SSH ou AWS SSM para acessar a porta local. Para ter um endereço HTTP remoto, use um proxy HTTPS em rede privada com acesso restrito e sem registro de cabeçalhos de autenticação ou corpos.

A unidade mantém o estado em `/var/lib/kiro-api`. Use uma instância da API por diretório de estado. `KIRO_API_HOST` define o endereço de escuta (padrão `127.0.0.1`). `KIRO_API_MAX_CONCURRENCY` limita o total de operações ativas (padrão 4). `KIRO_API_TURN_TIMEOUT_MS` define o prazo de um turno (padrão 180000 ms). Configure o timeout do proxy acima desse valor se usar proxy.
