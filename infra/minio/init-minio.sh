#!/bin/sh
# Creates the application bucket in MinIO (idempotent). Run by the minio-init service.
#   public/   banners (anonymous read, served at /storage/<bucket>/public/...)
#   private/  ticket PDFs (only through presigned URLs)
set -eu

mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
mc mb --ignore-existing "local/$S3_BUCKET"
mc anonymous set download "local/$S3_BUCKET/public"
echo "[minio-init] bucket $S3_BUCKET ready"
