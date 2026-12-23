#!/bin/sh
set -e
cd "$(dirname "$0")"
export GOOS=linux CGO_ENABLED=0
go vet .
for arch in amd64 arm64; do
  GOARCH=$arch go build -trimpath -ldflags "-s -w" -o "dist/probe-linux-$arch" .
done
