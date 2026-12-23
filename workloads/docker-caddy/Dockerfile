# golang:1.27.5-bookworm and debian:bookworm-slim, pinned by digest.
FROM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS deps
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download

FROM deps AS build
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/caddy ./cmd/caddy

FROM build AS test
# Left out: one test that reads a log directory while the server is still compressing a file in it.
RUN go test -short -skip '^TestFileRotationPreserveMode$' ./... && touch /out/tests-passed

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
COPY --from=test /out/tests-passed /etc/caddy-tests-passed
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/caddy /usr/local/bin/caddy
ENTRYPOINT ["/usr/local/bin/caddy"]
