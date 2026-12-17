# Como rodar a API do Kiro CLI

## Iniciar no Windows

Abra o PowerShell e rode:

```powershell
wsl.exe -d Ubuntu -e bash /mnt/c/Users/devmk/Desktop/Kiro-api/deploy/start-local.sh
```

O script usa Node.js 22 ou superior dentro do Ubuntu. Ele instala o Kiro CLI dedicado se necessário e reutiliza os tokens e as sessões salvos em `~/.local/share/kiro-api`. Quando aparecer `Kiro API listening at 8080`, deixe esse terminal aberto.

Em outro PowerShell, confira se a API está disponível:

```powershell
curl.exe -fsS http://127.0.0.1:8080/healthz
```

O retorno esperado é `{"status":"ok"}`. Para parar a API, pressione **Ctrl+C** no terminal onde ela está rodando.

Para rodar em segundo plano, sem deixar um terminal aberto, use `wsl.exe -d Ubuntu -e bash /mnt/c/Users/devmk/Desktop/Kiro-api/deploy/start-background.sh`. A saída fica em `~/.local/share/kiro-api/api.log` no Ubuntu. Para parar, use `wsl.exe -d Ubuntu -e pkill -f Kiro-api/server.mjs`.

Se já estiver no Ubuntu ou WSL, execute `bash deploy/start-local.sh` na pasta do projeto. Para instalar como serviço em um VPS, siga a seção [VPS ou EC2](../README.md#vps-ou-ec2).

## Iniciar com Docker

Com o Docker Desktop aberto, rode na pasta do projeto:

```powershell
Copy-Item env.example .env   # preencha GATEWAY_TOKEN_AWS e GATEWAY_TOKEN_KIRO
docker compose up -d --build
curl.exe -fsS http://127.0.0.1:8080/healthz
```

Use a porta 8080 só para um modo por vez. Se a API do WSL estiver rodando, pare essa API antes ou defina `KIRO_API_HOST_PORT=8081` no `.env`. Os logins do Docker ficam no volume `kiro-api-state`, separados dos logins do WSL, então cada perfil precisa entrar de novo. Para ver os logs, use `docker compose logs -f`. Para parar, use `docker compose down`. Detalhes na seção [Docker e Compose](../README.md#docker-e-compose).

## Usar no Postman

1. Importe a [coleção Kiro API local — Guia completo](Kiro%20API.postman_collection.json).
2. Selecione o ambiente **Kiro API local — AWS** ou **Kiro API local — Kiro**. Se precisar importar esses ambientes no Windows, os arquivos estão em `%LOCALAPPDATA%\Kiro-api`. Eles contêm o token do perfil e devem ficar privados.
3. Rode **Saúde** e **Estado do login**. Se o perfil pedir login, rode **Iniciar login** e depois **Consultar link e código**. Abra o endereço indicado e conclua a autenticação no navegador.
4. Rode **Listar modelos** e escolha um ID disponível no ambiente. Depois use **Enviar mensagem**. Para retomar a conversa, use **Continuar conversa** com o `session_id` do primeiro turno.
5. Para entrar com outro método, use uma das requisições **Login:**. Para uma conta AWS com link personalizado, use **Login: AWS IAM Identity Center (link personalizado)** e ajuste as variáveis `start_url` e `region` da coleção. Se o perfil já estiver conectado, rode **Sair da conta do perfil** antes.
6. Use **Enviar mensagem com esforço** para definir `effort` e **Enviar mensagem em streaming** para receber a resposta em partes. **Listar sessões** mostra as conversas do perfil e **Apagar sessão** remove a sessão em `session_id`. **Status do serviço** mostra a versão do CLI e a ocupação.

O `base_url` local é `http://127.0.0.1:8080`. Se montar o ambiente manualmente, use o token do perfil escolhido como `gateway_token`. O script guarda o token AWS em `~/.local/share/kiro-api/aws.token` e o do Kiro padrão em `~/.local/share/kiro-api/kiro.token`.
