# EventFlow — Backend

Plataforma de venda e emissão de ingressos para eventos, em **microserviços** Node.js, consumida pelo frontend [`events-frontend`](https://github.com/wildneifrank/events-frontend).

> **Trabalho Prático 2 — Desenvolvimento de Software para Nuvem (UFC).** Implantação com **Docker e Docker Compose** da aplicação do Trabalho 1. O DynamoDB continua na AWS. Os demais serviços gerenciados foram trocados por containers.

## Sumário

- [O que mudou do TP1 para o TP2](#o-que-mudou-do-tp1-para-o-tp2)
- [Arquitetura](#arquitetura)
- [Como executar](#como-executar)
- [Acessos](#acessos)
- [Roteiro de verificação](#roteiro-de-verificação)
- [Evidências de funcionamento](#evidências-de-funcionamento)
- [Docker Compose em detalhe](#docker-compose-em-detalhe)
- [Dockerfiles](#dockerfiles)
- [Desenvolvimento local (sem containers)](#desenvolvimento-local-sem-containers)
- [Solução de problemas](#solução-de-problemas)
- [Kubernetes (extra)](#kubernetes-extra)
- [Referência da aplicação](#referência-da-aplicação)

## O que mudou do TP1 para o TP2

| Requisito do TP2                          | TP1 (AWS)               | TP2 (Docker)                                          | Onde no código                                       |
| ----------------------------------------- | ----------------------- | ----------------------------------------------------- | ---------------------------------------------------- |
| 1.1 NoSQL continua na AWS                 | DynamoDB                | **DynamoDB (AWS)**: gravação e **consulta** do log    | `packages/shared/src/audit`, `GET /api/admin/audit-logs` |
| 1.2 / 4. Relacional gerenciado pela equipe | Amazon RDS (PostgreSQL) | Container `postgres:16-alpine`                        | `packages/db` (Prisma)                               |
| 1.3 / 5. Arquivos no MinIO                | Amazon S3               | Container MinIO (banners e PDFs dos ingressos)        | `packages/shared/src/aws`, `infra/minio`             |
| 1.4 / 6. Fila de mensagens                | SNS + SQS               | Container **RabbitMQ** (exchange `topic` + filas + DLQ) | `packages/shared/src/messaging`                      |
| 2. Dockerfile do backend e do worker      | —                       | `Dockerfile` (multi-stage, `--build-arg APP=...`)     | `Dockerfile`                                         |
| 3. Dockerfile do frontend                 | —                       | `events-frontend/Dockerfile` (Vite + nginx)           | repositório do frontend                              |
| 7. Docker Compose                         | Terraform + EC2         | `docker compose up` sobe **tudo**                     | `docker-compose.yml`                                 |
| Cache (não exigido, mantido)              | ElastiCache             | Container `redis:7-alpine`                            | `packages/shared/src/cache`                          |

## Arquitetura

```mermaid
flowchart LR
    browser([Navegador]) -->|":3000"| frontend

    subgraph net_front["rede frontend"]
        frontend["frontend<br/>nginx + SPA React"]
    end

    subgraph net_back["rede backend"]
        auth["auth-service :3001"]
        catalog["catalog-service :3002"]
        sales["sales-service :3003"]
        worker["processing-worker"]
        postgres[(PostgreSQL)]
        redis[(Redis)]
        rabbit{{RabbitMQ}}
        minio[(MinIO)]
    end

    frontend -->|"/api/auth/*"| auth
    frontend -->|"/api/events*"| catalog
    frontend -->|"/api/* (pedidos, ingressos, admin)"| sales
    frontend -->|"/storage/*"| minio

    auth & catalog & sales --> postgres
    auth & catalog & sales --> redis
    catalog -->|"BANNER_UPLOADED / EVENT_CANCELLED / EVENT_DELETED"| rabbit
    sales -->|"ORDER_PAID"| rabbit
    rabbit -->|"image-jobs / ticket-jobs / notification-jobs / cleanup-jobs"| worker
    catalog & sales & worker --> minio
    worker --> postgres

    auth & catalog & sales & worker -.->|"log de CRUD"| dynamo[("Amazon DynamoDB<br/>(AWS)")]
```

- O **frontend** (nginx) é a única porta de entrada. Ele serve a SPA e repassa `/api/*` para os serviços e `/storage/*` para o MinIO. Assim o navegador só conhece `http://localhost:3000`.
- O **processing-worker** é desacoplado das APIs pelo RabbitMQ:
  - `ORDER_PAID` → gera o PDF do ingresso com QR code e o grava no MinIO;
  - `BANNER_UPLOADED` → redimensiona o banner em três tamanhos;
  - `EVENT_CANCELLED` → avisa os compradores do evento cancelado (envio simulado em log);
  - `EVENT_DELETED` → apaga do MinIO o banner, as variantes e os PDFs dos ingressos do evento excluído.
- Toda ação de CRUD é registrada no **DynamoDB** com tipo da ação, dados manipulados e horário. O admin consulta esse log na tela **Auditoria**.

### Mensageria (RabbitMQ)

| Elemento                              | Tipo            | Papel                                                                 |
| ------------------------------------- | --------------- | --------------------------------------------------------------------- |
| `eventflow.domain-events`             | exchange topic  | As APIs publicam com routing key = tipo da mensagem                   |
| `eventflow-ticket-jobs`               | fila quorum     | Recebe `ORDER_PAID` e é consumida pelo worker                         |
| `eventflow-image-jobs`                | fila quorum     | Recebe `BANNER_UPLOADED` e é consumida pelo worker                    |
| `eventflow-notification-jobs`         | fila quorum     | Recebe `EVENT_CANCELLED` e é consumida pelo worker                    |
| `eventflow-cleanup-jobs`              | fila quorum     | Recebe `EVENT_DELETED` e é consumida pelo worker                      |
| `eventflow.dead-letter` + filas `-dlq` | exchange + filas | Mensagens inválidas, ou que falharam 3 vezes (`x-delivery-limit`)     |

O publisher usa *publisher confirms* e mensagens persistentes. O consumer faz `ack` só depois de o handler terminar. Em caso de erro faz `nack` com requeue até o limite de entregas, e os handlers são idempotentes.

### Arquivos (MinIO)

| Prefixo no bucket `eventflow-assets` | Conteúdo                   | Acesso                                                                         |
| ------------------------------------ | -------------------------- | ------------------------------------------------------------------------------ |
| `public/banners/`                    | Banners e variantes        | Leitura anônima: `http://localhost:3000/storage/eventflow-assets/public/...`   |
| `private/tickets/`                   | PDF dos ingressos          | Somente por **URL pré-assinada** (expira), gerada pelo sales-service           |

A URL pré-assinada é assinada para o host interno `minio:9000`. O nginx repassa `/storage/` para o MinIO com esse mesmo `Host`, e por isso a assinatura continua válida para o navegador.

## Como executar

### Pré-requisitos

- Docker com Docker Compose v2 (`docker compose version`)
- Git
- Credenciais da AWS para o DynamoDB (AWS Academy Learner Lab)

Node.js **não** é necessário: o build acontece dentro das imagens.

### 1. Baixar o código

Os dois repositórios devem ficar **lado a lado**, porque o compose builda o frontend a partir de `../events-frontend`:

```bash
mkdir eventflow && cd eventflow
git clone https://github.com/gabrimoreira/events-backend.git
git clone https://github.com/wildneifrank/events-frontend.git
cd events-backend
```

> Se o frontend estiver em outro caminho, defina `FRONTEND_PATH=/caminho/do/events-frontend` no `.env`.

### 2. Configurar o ambiente

```bash
cp .env.example .env
```

Abra o `.env` e preencha as credenciais da AWS. No Learner Lab, ficam em **AWS Details → AWS CLI → Show**:

```dotenv
AWS_ACCESS_KEY_ID=ASIA...
AWS_SECRET_ACCESS_KEY=...
AWS_SESSION_TOKEN=...
```

> As credenciais do Learner Lab **expiram quando a sessão termina**. Ao iniciar uma nova sessão, atualize o `.env` e rode `docker compose up -d` de novo, para recriar os containers com as novas variáveis.
>
> Sem credenciais a aplicação funciona normalmente, mas o log de auditoria não é gravado e a tela **Auditoria** mostra um aviso.

O restante do `.env` já vem com valores que funcionam: portas, usuários e senhas do Postgres, RabbitMQ e MinIO, e o `JWT_SECRET`.

### 3. Gerar as imagens e subir os serviços

```bash
docker compose up -d --build
```

Esse único comando:

1. builda as imagens `eventflow/auth-service`, `catalog-service`, `sales-service`, `processing-worker`, `migrate` e `frontend`;
2. sobe Postgres, Redis, RabbitMQ e MinIO e espera os *healthchecks*;
3. roda os jobs de inicialização:
   - `minio-init`: cria o bucket e a política pública de `public/`;
   - `dynamodb-init`: cria a tabela na AWS, se ainda não existir;
   - `migrate`: aplica as migrations e popula o banco vazio com os dados de demonstração;
4. sobe as APIs e o worker e, quando as APIs estão saudáveis, o frontend.

Acompanhe com:

```bash
docker compose ps          # todos "running (healthy)" e os jobs "exited (0)"
docker compose logs -f processing-worker
```

A primeira execução leva alguns minutos por causa do `npm ci` e do build. As seguintes usam o cache.

### 4. Parar

```bash
docker compose down        # para e remove os containers (mantém os dados)
docker compose down -v     # também apaga os volumes (Postgres, MinIO, RabbitMQ)
```

## Acessos

| O quê                    | URL                                | Credenciais                     |
| ------------------------ | ---------------------------------- | ------------------------------- |
| **Aplicação (frontend)** | http://localhost:3000              | contas abaixo                   |
| API (pelo nginx)         | http://localhost:3000/api          | Bearer token do login           |
| Painel do RabbitMQ       | http://localhost:15672             | `eventflow` / `eventflow`       |
| Console do MinIO         | http://localhost:9001              | `eventflow` / `eventflow-secret` |
| PostgreSQL               | `localhost:5432`, banco `eventflow` | `eventflow` / `eventflow`       |

| Perfil        | E-mail                | Senha      |
| ------------- | --------------------- | ---------- |
| Cliente       | `ana@eventflow.com`   | `demo123`  |
| Administrador | `admin@eventflow.com` | `admin123` |

## Roteiro de verificação

Cada passo exercita um item da pontuação.

1. **Compose:** `docker compose ps` mostra todos os serviços saudáveis e os jobs `migrate`, `minio-init` e `dynamodb-init` com `exited (0)`.
2. **Postgres:** entre como admin e abra **Eventos** (dados do seed). Para conferir direto no banco:
   ```bash
   docker compose exec postgres psql -U eventflow -c 'SELECT id, title, status FROM events LIMIT 5;'
   ```
3. **MinIO (upload):** em **Admin → Eventos → Novo evento**, envie um banner e salve. O arquivo aparece no console do MinIO em `eventflow-assets/public/banners/`.
4. **RabbitMQ (produção e consumo):** ao salvar o evento, a mensagem `BANNER_UPLOADED` passa por `eventflow-image-jobs`. Veja no painel (aba *Queues*) e no log do worker (`banner resized` / `ticket PDFs issued`). As variantes `-thumb`, `-card` e `-hero` (`.webp`) aparecem no MinIO, em `public/banners/variants/`.
5. **Compra:** entre como cliente, compre um ingresso. O pedido é gravado no Postgres e a mensagem `ORDER_PAID` vai para `eventflow-ticket-jobs`. O ingresso nasce `processing` e, em segundos, o worker o marca como `valid`.
6. **MinIO (download):** em **Meus ingressos → ingresso → Baixar ingresso**, o PDF com QR code é baixado do MinIO por URL pré-assinada.
7. **DynamoDB (gravação e consulta):** entre como admin e abra **Auditoria**. Ali aparecem as ações dos passos anteriores, com filtro por entidade, ID, autor e ação. A tabela `eventflow-audit-log` também pode ser vista no console da AWS (DynamoDB → *Explore items*).

Pela API:

```bash
TOKEN=$(curl -s localhost:3000/api/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"admin@eventflow.com","password":"admin123"}' | sed -E 's/.*"token":"([^"]+)".*/\1/')
curl -s "localhost:3000/api/admin/audit-logs?entity=EVENT&limit=5" -H "Authorization: Bearer $TOKEN"
```

## Evidências de funcionamento

Capturas feitas em 22/11/2026, depois de uma instalação limpa (`docker compose down -v && docker compose up -d --build`) e do [roteiro de verificação](#roteiro-de-verificação):

- **telas** (frontend, MinIO, RabbitMQ): capturadas no Chrome;
- **terminal**: saída real dos comandos, renderizada como imagem;
- **PDF**: o arquivo gerado pelo worker e baixado pela aplicação.

### 1. Todos os serviços sobem com um comando (Docker Compose)

![docker compose ps](docs/prints/01-compose-ps.png)

### 2. Aplicação (frontend em nginx, porta 3000)

![Frontend](docs/prints/02-frontend.jpg)

### 3. MinIO: upload e armazenamento de arquivos

> O console aparece com o nome **SILO**, que é a marca da distribuição comunitária `pgsty/minio`. O servidor e a API S3 são os do MinIO.

Banner enviado pelo admin e variantes geradas pelo worker (`public/banners/variants/`):

![MinIO banners](docs/prints/03-minio-banners.jpg)

PDFs dos ingressos gerados pelo worker (`private/tickets/<pedido>/`):

![MinIO PDFs](docs/prints/03-minio-pdfs.jpg)

### 4. RabbitMQ: produção e consumo

Fila `eventflow-ticket-jobs` (quorum, com dead-letter e limite de 3 entregas) recebendo compras: publish, deliver e consumer ack, com 1 consumer (o worker):

![RabbitMQ](docs/prints/04-rabbitmq.jpg)

Logs dos produtores (`catalog-service`, `sales-service`) e do consumidor (`processing-worker`):

![Logs](docs/prints/05-worker-logs.png)

### 5. PostgreSQL: dados persistidos pela aplicação

![Postgres](docs/prints/06-postgres.png)

### 6. DynamoDB (AWS): gravação e consulta do log de CRUD

Tela **Admin → Auditoria**, que consulta o DynamoDB pela API:

![Auditoria](docs/prints/07-auditoria.jpg)

A mesma tabela lida direto na AWS com o AWS CLI:

![DynamoDB](docs/prints/08-dynamodb-aws.png)

### 7. Download do ingresso (MinIO, URL pré-assinada)

Ingresso validado pelo worker na aplicação, e o PDF com QR code baixado:

| Tela do ingresso | PDF baixado |
| --- | --- |
| ![Ingresso](docs/prints/09-ingresso.jpg) | ![PDF](docs/prints/09-ingresso-pdf.png) |

### 8. Kubernetes (extra)

Mesma stack num cluster kind: Deployments, Services ClusterIP e NodePort, Jobs e PVCs:

![Kubernetes](docs/prints/10-kubernetes.png)

![Pods](docs/prints/11-kubernetes-pods.png)

## Docker Compose em detalhe

### Serviços

| Serviço             | Imagem                                    | Tipo           | Depende de                                                   |
| ------------------- | ----------------------------------------- | -------------- | ------------------------------------------------------------ |
| `postgres`          | `postgres:16-alpine`                      | infraestrutura | —                                                            |
| `redis`             | `redis:7-alpine`                          | infraestrutura | —                                                            |
| `rabbitmq`          | `rabbitmq:4.1-management-alpine`          | infraestrutura | —                                                            |
| `minio`             | `pgsty/minio:RELEASE.2026-08-04T00-00-00Z` | infraestrutura | —                                                            |
| `minio-init`        | mesma do MinIO (usa o `mc`)               | job único      | `minio` saudável                                             |
| `dynamodb-init`     | `amazon/aws-cli:2.27.0`                   | job único      | —                                                            |
| `migrate`           | build `Dockerfile` (target `migrate`)     | job único      | `postgres` saudável                                          |
| `auth-service`      | build `Dockerfile` (`APP=auth-service`)   | API            | `migrate`, `minio-init`, `dynamodb-init` concluídos; `redis` e `rabbitmq` saudáveis |
| `catalog-service`   | build `Dockerfile` (`APP=catalog-service`) | API            | idem                                                         |
| `sales-service`     | build `Dockerfile` (`APP=sales-service`)  | API            | idem                                                         |
| `processing-worker` | build `Dockerfile` (`APP=processing-worker`) | worker      | idem                                                         |
| `frontend`          | build `../events-frontend/Dockerfile`     | borda (nginx)  | as 3 APIs e o `minio` saudáveis                              |

> **Sobre a imagem do MinIO:** a MinIO Inc. deixou de publicar as imagens `minio/minio` no Docker Hub e no quay.io. Usamos `pgsty/minio`, um build comunitário do mesmo código-fonte (AGPLv3) e compatível com a imagem oficial, com a versão fixada.

### Redes

| Rede       | Quem participa                                         | Por quê                                                               |
| ---------- | ------------------------------------------------------ | --------------------------------------------------------------------- |
| `frontend` | frontend, as 3 APIs, MinIO                             | O nginx só alcança o que precisa repassar                             |
| `backend`  | APIs, worker, Postgres, Redis, RabbitMQ, MinIO, jobs   | Bancos, cache e fila **não** são alcançáveis a partir do frontend     |

### Healthchecks

- **Postgres:** `pg_isready`.
- **Redis:** `redis-cli ping`.
- **RabbitMQ:** `rabbitmq-diagnostics ping`.
- **MinIO:** `/minio/health/ready`.
- **APIs:** `GET /health`, que testa o banco e o Redis.
- **Frontend:** `/healthz`.

As dependências usam `condition: service_healthy` ou `service_completed_successfully`, então nenhum serviço sobe antes do que ele usa.

O nginx resolve os nomes dos serviços a cada requisição (`resolver`). Recriar um container de API não deixa o frontend respondendo 502.

### Variáveis

O compose lê o `.env` da raiz para substituir variáveis (`${...}`). Nos containers, os endereços internos (`postgres`, `redis`, `rabbitmq`, `minio`) são definidos pelo próprio compose e prevalecem sobre os valores de desenvolvimento local do `.env`.

| Variável                                                     | Uso                                                       |
| ------------------------------------------------------------ | --------------------------------------------------------- |
| `APP_PORT`                                                   | Porta da aplicação (padrão 3000)                          |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`          | Banco relacional                                          |
| `RABBITMQ_USER`, `RABBITMQ_PASSWORD`                         | Broker                                                    |
| `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`, `S3_BUCKET`        | Armazenamento de arquivos                                 |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | DynamoDB na AWS                        |
| `AUDIT_TABLE`, `AUDIT_LOG_READS`                             | Tabela do log; registrar também leituras                  |
| `JWT_SECRET`, `JWT_TTL_HOURS`                                | Token de acesso (mesmo segredo em todos os serviços)      |
| `*_PORT`                                                     | Portas publicadas para depuração (Postgres, Redis, RabbitMQ, MinIO) |
| `FRONTEND_PATH`                                              | Caminho do repositório do frontend (padrão `../events-frontend`) |

## Dockerfiles

### Backend e worker: `Dockerfile` (multi-stage)

| Stage     | O que faz                                                                                  |
| --------- | ------------------------------------------------------------------------------------------ |
| `deps`    | `npm ci` do monorepo, com cache de camadas pelos `package.json`, e geração do Prisma Client |
| `migrate` | `prisma migrate deploy` + seed (só se o banco estiver vazio). Usado pelo job `migrate`    |
| `build`   | `tsup` do serviço escolhido por `--build-arg APP=...` e `npm prune --omit=dev`             |
| `runtime` | `node:22-alpine` só com `node_modules` de produção e o bundle, executando como usuário `node` |

```bash
docker build --target runtime --build-arg APP=sales-service -t eventflow/sales-service .
```

### Frontend: `events-frontend/Dockerfile`

| Stage   | O que faz                                                                                    |
| ------- | -------------------------------------------------------------------------------------------- |
| `build` | `npm ci` + `vite build` com `VITE_API_URL=/api` (relativa: funciona em qualquer host ou porta) |
| runtime | `nginx:1.29-alpine` servindo o `dist/` e o template `nginx/default.conf.template` (proxy de `/api` e `/storage`) |

## Desenvolvimento local (sem containers)

Requer Node 22 (`.nvmrc`). A infraestrutura roda no compose e os serviços rodam no host, com reload:

```bash
npm install
cp .env.example .env
docker compose up -d postgres redis rabbitmq minio minio-init dynamodb-init
npm run db:migrate && npm run db:seed
npm run dev                                   # 3 APIs + worker
# no events-frontend: VITE_USE_MOCKS=false VITE_API_URL=/api npm run dev  (http://localhost:5174)
```

O Vite repassa `/api` para os serviços e `/storage` para o MinIO em `localhost:9000` (`vite.config.ts`).

## Solução de problemas

| Sintoma                                                      | Causa / solução                                                                                     |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `port is already allocated`                                  | Mude `APP_PORT` ou a porta correspondente no `.env`                                                  |
| Tela **Auditoria** com "Verifique as credenciais AWS"        | Credenciais ausentes ou expiradas. Atualize o `.env` e rode `docker compose up -d`                   |
| `dynamodb-init` com `WARNING`                                | Mesmo caso acima. O job nunca bloqueia a stack                                                       |
| `failed to read dockerfile` / contexto do frontend           | O `events-frontend` não está ao lado deste repositório. Ajuste `FRONTEND_PATH`                        |
| Ingresso fica em `processing`                                | Veja `docker compose logs processing-worker` e a aba *Queues* do RabbitMQ (mensagens nas filas `-dlq`) |
| Quero recomeçar do zero                                      | `docker compose down -v && docker compose up -d --build`                                             |

## Kubernetes (extra)

A pasta [`k8s/`](k8s/README.md) descreve a mesma stack para Kubernetes:

- Deployments para todos os serviços;
- Services **ClusterIP** (internos) e **NodePort** (frontend em `30080`);
- ConfigMap para as variáveis não sensíveis;
- **Secret** criado a partir de um arquivo fora do Git;
- PVCs para os dados;
- Jobs de inicialização.

O passo a passo com kind ou minikube está em [`k8s/README.md`](k8s/README.md).

```bash
kubectl -n eventflow create secret generic eventflow-secrets --from-env-file=k8s/secrets.env
kubectl apply -k k8s/
```

## Referência da aplicação

### Stack

| Camada    | Tecnologia                                                   |
| --------- | ------------------------------------------------------------ |
| Runtime   | Node.js 22 + TypeScript 6 (strict)                           |
| HTTP      | Express 5 + zod 4 (mensagens em português)                   |
| Banco     | PostgreSQL 16 + Prisma 7 (`@prisma/adapter-pg`)              |
| Cache     | Redis 7 (ioredis)                                            |
| Arquivos  | MinIO via AWS SDK v3 (`@aws-sdk/client-s3`, URLs pré-assinadas) |
| Fila      | RabbitMQ 4 (amqplib)                                         |
| NoSQL     | Amazon DynamoDB (AWS SDK v3)                                 |
| Auth      | JWT HS256 + bcryptjs                                         |
| Logs      | pino (JSON)                                                  |
| Build     | tsup + Docker multi-stage                                    |
| Borda     | nginx (imagem do frontend)                                   |

### Endpoints

As respostas seguem os tipos de `@eventflow/shared/types` (listas em `Paginated<T>`). Os erros saem como `{ "message": "...", "code": "..." }`.

| Serviço         | Endpoints                                                                                   | Acesso                       |
| --------------- | ------------------------------------------------------------------------------------------- | ---------------------------- |
| auth-service    | `POST /auth/login`, `POST /auth/register`, `GET/PATCH /auth/me`, `POST /auth/logout`        | público / logado             |
| catalog-service | `GET /events`, `GET /events/cities`, `GET /events/:id`                                      | público (admin vê rascunhos) |
|                 | `POST /events`, `PUT/DELETE /events/:id`                                                    | admin                        |
| sales-service   | `POST /orders` (compra), `GET /orders/:id`, `GET /me/tickets?scope=`, `GET /me/tickets/:id` | logado                       |
|                 | `GET /orders`, `GET /tickets`, `GET /admin/dashboard`                                       | admin                        |
|                 | `GET /admin/audit-logs?entity=&entityId=&actorId=&action=&limit=&cursor=` (DynamoDB)        | admin                        |

Cancelar e excluir eventos:

- `PUT /events/:id` com `status: "cancelled"` invalida os ingressos, estorna os pedidos e publica `EVENT_CANCELLED`. Um evento cancelado não pode voltar a outro status.
- `DELETE /events/:id` apaga o evento quando ele não tem pedidos. Com pedidos, o evento precisa estar cancelado ou encerrado e é **arquivado** (`deleted_at`): some das listagens, mas pedidos e ingressos continuam no histórico. Nos dois casos, o banner e os PDFs são removidos do MinIO via `EVENT_DELETED`.

O log de auditoria pode ser consultado de três formas:

- `entity` + `entityId` → `Query` pela chave `pk`;
- `actorId` → `Query` no GSI `actor-index`;
- sem chave → `Scan`.

A paginação usa o `cursor` retornado em `nextCursor`.

### Mensagens assíncronas

| Mensagem          | Publicada por   | Fila                    | Worker faz                                                     |
| ----------------- | --------------- | ----------------------- | -------------------------------------------------------------- |
| `ORDER_PAID`      | sales-service   | `eventflow-ticket-jobs` | Gera QR code + PDF, grava no MinIO e muda o ingresso para `valid` |
| `BANNER_UPLOADED` | catalog-service | `eventflow-image-jobs`  | Redimensiona o banner (thumb/card/hero) e grava as variantes   |
| `EVENT_CANCELLED` | catalog-service | `eventflow-notification-jobs` | Avisa cada comprador (simulado em log) e registra na auditoria |
| `EVENT_DELETED`   | catalog-service | `eventflow-cleanup-jobs` | Apaga do MinIO o banner, as variantes e os PDFs dos ingressos   |

### Estrutura

```
apps/
├── auth-service/        # cadastro, login, perfil, logout
├── catalog-service/     # eventos, lotes, cidades, banner → MinIO
├── sales-service/       # compra, pedidos, ingressos, dashboard, consulta da auditoria
└── processing-worker/   # consome o RabbitMQ: PDF/QR do ingresso, resize do banner,
                         #   aviso de cancelamento e limpeza do MinIO
packages/
├── shared/              # @eventflow/shared: types, http, aws (S3/DynamoDB), audit,
│                        #   cache, messaging (RabbitMQ), config, utils
└── db/                  # @eventflow/db: schema Prisma, migrations, seed, client
infra/
├── minio/               # init-minio.sh: bucket + política pública (job minio-init)
├── dynamodb/            # create-table.sh: tabela de auditoria na AWS (job dynamodb-init)
└── terraform/, scripts/ # infraestrutura AWS do Trabalho 1 (histórico; não usada no TP2)
k8s/                     # manifests Kubernetes (extra)
Dockerfile               # imagem de qualquer serviço (--build-arg APP=...) e target migrate
docker-compose.yml       # stack completa do TP2
```

### Padrões do código

- **Fluxo:** `routes/*.routes.ts` → `parseWith(schema, req.body)` → `services/*.service.ts` → `repositories` → `utils/mappers.ts`.
- **Erros:** `new ApiError(mensagem, status, código)`.
- **Auth:** `requireAuth(auth)`, `requireAdmin`, `optionalAuth(auth)`. Nos handlers, `currentUser(req)`.
- **Audit:** `audit.log({ action, entity, entityId, actorId, data })` em toda mutação. Nunca derruba a requisição: data URLs são truncadas e senhas redigidas.
- **Cache:** `cache.remember(...)` nas leituras e `cache.invalidate(...)` após escritas.
- **Mensagens:** `publisher.publish({ type: 'ORDER_PAID', … })` depois do commit. Os handlers do worker são **idempotentes**, porque a mensagem pode ser reentregue.
