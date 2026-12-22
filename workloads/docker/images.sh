# shellcheck shell=bash
# The pinned images of the docker workload. Sourced by setup.sh and work.sh.
# shellcheck disable=SC2034
NODE_IMAGE="node:22@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63"
# shellcheck disable=SC2034
PYTHON_IMAGE="python:3.12-slim@sha256:d348349087e79cfc52b4a3eda389c62ff9cee8f71f01cafb9e0f4e3e7eb70c14"
# shellcheck disable=SC2034
UBUNTU_IMAGE="ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09"
# shellcheck disable=SC2034
POSTGRES_IMAGE="postgres:17@sha256:1b1eb5b6a5814539681da4115da7c68dba070af277f94e0a771b05d3b2ff4b3a"
PG_CONTAINER="bench-postgres"
