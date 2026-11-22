# EventFlow no Kubernetes (pontuação extra)

A mesma stack do `docker-compose.yml`, descrita com **Deployments**, **Services** (ClusterIP e NodePort), **ConfigMap**, **Secret**, **PVCs** e **Jobs**.

## Recursos

| Arquivo           | Conteúdo                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| `namespace.yaml`  | Namespace `eventflow`                                                                                 |
| `configmap.yaml`  | `eventflow-config` (variáveis não sensíveis) e `eventflow-init-scripts` (scripts do MinIO e DynamoDB)  |
| `infra.yaml`      | Postgres, Redis, RabbitMQ e MinIO: Deployment + Service **ClusterIP** (+ PVC)                          |
| `jobs.yaml`       | Jobs `migrate` (migrations + seed), `minio-init` (bucket) e `dynamodb-init` (tabela na AWS)            |
| `backend.yaml`    | `auth-service`, `catalog-service`, `sales-service` (Service **ClusterIP**) e `processing-worker`        |
| `frontend.yaml`   | nginx + SPA, com Service **NodePort 30080**                                                           |
| `kustomization.yaml` | Aplica tudo com `kubectl apply -k k8s/`                                                            |

### Services

| Service           | Tipo      | Porta                   | Acesso                                      |
| ----------------- | --------- | ----------------------- | ------------------------------------------- |
| `frontend`        | NodePort  | 80 → **30080**          | Aplicação: `http://<ip-do-nó>:30080`        |
| `rabbitmq-ui`     | NodePort  | 15672 → **31672**       | Painel do RabbitMQ (demonstração)           |
| `minio-console`   | NodePort  | 9001 → **30901**        | Console do MinIO (demonstração)             |
| `auth-service`, `catalog-service`, `sales-service` | ClusterIP | 3001 / 3002 / 3003 | Só dentro do cluster, pelo nginx do frontend |
| `postgres`, `redis`, `rabbitmq`, `minio` | ClusterIP | 5432 / 6379 / 5672 / 9000 | Só dentro do cluster              |

### Credenciais e variáveis

- **ConfigMap `eventflow-config`:** tudo o que não é segredo (endereços internos, bucket, região, tabela). Os pods o recebem com `envFrom`.
- **Secret `eventflow-secrets`:** senhas do Postgres, RabbitMQ e MinIO, `JWT_SECRET` e as credenciais da AWS.
  - É criado **a partir de um arquivo local fora do Git** (`k8s/secrets.env`, que está no `.gitignore`). Nenhuma senha fica nos manifests versionados.
  - Cada pod recebe só as chaves de que precisa, via `secretKeyRef`. As URLs de conexão são montadas com expansão `$(VAR)`, por exemplo `postgresql://$(POSTGRES_USER):$(POSTGRES_PASSWORD)@postgres:5432/...`. Assim a senha não aparece no YAML.
- Os pods do backend rodam como usuário não-root (`runAsNonRoot`, UID 1000).

## Como executar

Pré-requisitos: `kubectl` e um cluster local, por exemplo [kind](https://kind.sigs.k8s.io/) ou [minikube](https://minikube.sigs.k8s.io/). Os comandos abaixo rodam na raiz do `events-backend`.

### 1. Gerar as imagens

As imagens são as mesmas do compose:

```bash
docker compose build
```

### 2. Criar o cluster e carregar as imagens

**kind**, publicando o NodePort 30080 no host:

```bash
cat <<'YAML' | kind create cluster --name eventflow --config -
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    extraPortMappings:
      - { containerPort: 30080, hostPort: 30080 }
      - { containerPort: 31672, hostPort: 31672 }
      - { containerPort: 30901, hostPort: 30901 }
YAML

for img in migrate auth-service catalog-service sales-service processing-worker frontend; do
  kind load docker-image eventflow/$img:latest --name eventflow
done
```

> **Docker instalado via snap (Ubuntu):** o `kind load` falha com `invalid output path: stat /tmp/images-tar...`, porque o Docker do snap não acessa o `/tmp`. Use uma pasta temporária dentro do projeto:
> ```bash
> mkdir -p .kind-tmp
> for img in migrate auth-service catalog-service sales-service processing-worker frontend; do
>   TMPDIR=$PWD/.kind-tmp kind load docker-image eventflow/$img:latest --name eventflow
> done
> rm -rf .kind-tmp
> ```

**minikube**:

```bash
minikube start
for img in migrate auth-service catalog-service sales-service processing-worker frontend; do
  minikube image load eventflow/$img:latest
done
```

### 3. Criar o Secret (fora do Git)

```bash
cp k8s/secrets.example.env k8s/secrets.env       # edite senhas e credenciais da AWS
kubectl apply -f k8s/namespace.yaml
kubectl -n eventflow create secret generic eventflow-secrets --from-env-file=k8s/secrets.env
```

### 4. Aplicar os manifests

```bash
kubectl apply -k k8s/
kubectl -n eventflow get pods -w      # jobs "Completed", demais "Running" e READY 1/1
```

### 5. Acessar

- kind: http://localhost:30080
- minikube: `minikube service -n eventflow frontend --url`

As contas de demonstração são as mesmas do README principal.

## Comandos úteis

```bash
kubectl -n eventflow get deploy,svc,pvc,jobs
kubectl -n eventflow logs deploy/processing-worker -f
kubectl -n eventflow describe secret eventflow-secrets        # mostra só as chaves, não os valores

# Credenciais da AWS renovadas: recriar o Secret e reiniciar os pods
kubectl -n eventflow create secret generic eventflow-secrets --from-env-file=k8s/secrets.env \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n eventflow rollout restart deploy

# Escalar uma API horizontalmente
kubectl -n eventflow scale deploy/catalog-service --replicas=3

# Remover tudo
kubectl delete namespace eventflow
```

## Validação realizada

Testado com kind v0.29 (Kubernetes v1.33):

- todos os pods `Running`, 0 restarts, e os 3 Jobs `Completed`;
- o mesmo roteiro ponta a ponta do compose passou pela NodePort 30080: login, CRUD de usuário e evento, upload no MinIO, mensagens no RabbitMQ consumidas pelo worker, PDF por URL pré-assinada e consulta ao DynamoDB da AWS;
- com `catalog-service` escalado para 3 réplicas, 20 de 20 requisições responderam 200;
- após recriar um pod (novo IP), o frontend continuou funcionando;
- nenhuma senha aparece nos manifests nem nos Deployments, Jobs e ConfigMaps aplicados: só no Secret.

## Observações

- O nginx do frontend usa FQDNs (`auth-service.eventflow.svc.cluster.local`), porque o `resolver` do nginx não aplica os domínios de busca do `resolv.conf`.
- `STORAGE_HOST=minio:9000` precisa ser igual ao host de `S3_ENDPOINT`. As URLs pré-assinadas dos PDFs são assinadas para esse host.
- As APIs têm `readinessProbe` em `/health`. Elas só recebem tráfego quando o banco e o Redis respondem.
