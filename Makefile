# Node image build and push (SPEC §14.3).
#
# The cluster's buildkit daemon is the builder: there is no docker on the
# development node, and the image is pushed straight to the in-cluster registry.
# `buildctl` speaks to it over TCP, and the registry credential is the
# `registry-client` Secret, never a file in this repository.
#
# The frontend is `dockerfile.v0` on purpose. BuildKit v0.35 rejects the
# `dockerfile.v1` name (and `gateway.v0`) with "exit code: 1" before it reads the
# Dockerfile, so the working invocation is the v0 one below.
#
#   make check              # typecheck + assets + tests, exactly `npm run check`
#   make build              # build and push :<short-sha> and :dev
#   make push               # build only, push is part of build
#   make image-tar          # OCI archive at /tmp/node-image.tar, no push
#
# Override the tag or registry:
#   make build TAG=$(git rev-parse --short HEAD) REGISTRY=registry.example:5000

SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c

REGISTRY ?= registry.feavyai.svc.cluster.local:5000
REPOSITORY ?= kab/node
TAG ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo dev)
DEV_TAG ?= dev
BUILDKIT_HOST ?= tcp://buildkitd.feavyai.svc.cluster.local:1234
DOCKER_CONFIG ?= /tmp/dockercfg
SECRET_NAME ?= registry-client
NAMESPACE ?= kubeappbuilder
IMAGE := $(REGISTRY)/$(REPOSITORY)

export BUILDKIT_HOST
export DOCKER_CONFIG

.PHONY: help check typecheck test assets build push image-tar registry-auth clean

help: ## Show the targets
	@grep -E '^[a-z-]+:.*?## ' $(MAKEFILE_LIST) | awk -F':.*?## ' '{printf "  %-14s %s\n", $$1, $$2}'

check: ## typecheck, assets, and the whole test suite
	npm run check

typecheck: ## tsc --noEmit only
	npm run typecheck

test: ## node --test over tests/**/*.test.ts
	npm test

assets: ## the no-op asset step that still asserts the CSP invariants
	npm run assets

registry-auth: ## materialise the registry credential from the Secret (never committed)
	@mkdir -p "$(DOCKER_CONFIG)"
	@kubectl get secret "$(SECRET_NAME)" -n "$(NAMESPACE)" -o jsonpath='{.data.config\.json}' \
		| base64 -d > "$(DOCKER_CONFIG)/config.json"
	@echo "wrote $(DOCKER_CONFIG)/config.json"

# One `buildctl` per tag. This buildkit (v0.35.1) honours a single `name=` in
# `--output type=image` and silently drops the rest — both the comma-less and the
# comma-quoted forms produced only the last tag — so two invocations are the only
# reliable way to publish two tags. The second is cache-warm: same context, same
# Dockerfile, no layer rebuilt.
build: registry-auth ## build the image and push :$(TAG) and :$(DEV_TAG)
	buildctl build \
		--frontend dockerfile.v0 \
		--local context=. \
		--local dockerfile=. \
		--progress plain \
		--output type=image,name=$(IMAGE):$(TAG),push=true
	buildctl build \
		--frontend dockerfile.v0 \
		--local context=. \
		--local dockerfile=. \
		--progress plain \
		--output type=image,name=$(IMAGE):$(DEV_TAG),push=true
	@echo "pushed $(IMAGE):$(TAG) and $(IMAGE):$(DEV_TAG)"

push: build ## alias for build: the push is part of the output

image-tar: registry-auth ## build to an OCI archive at /tmp/node-image.tar without pushing
	buildctl build \
		--frontend dockerfile.v0 \
		--local context=. \
		--local dockerfile=. \
		--progress plain \
		--output type=oci,dest=/tmp/node-image.tar
	@echo "wrote /tmp/node-image.tar"

clean: ## remove local build by-products
	rm -f /tmp/node-image.tar
