FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod go.sum* ./
RUN go mod download
COPY *.go ./
RUN go mod tidy && go vet . && CGO_ENABLED=0 go build -o /kuber-anchor .

FROM alpine:3.20
RUN adduser -D -u 10001 chaincode
USER chaincode
COPY --from=build /kuber-anchor /kuber-anchor
EXPOSE 9999
ENTRYPOINT ["/kuber-anchor"]
