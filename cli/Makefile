BINARY := nexusdock-cli
BUILD_DIR := bin

.PHONY: build test test-race vet clean install

build:
	@mkdir -p $(BUILD_DIR)
	go build -trimpath -o $(BUILD_DIR)/$(BINARY) ./cmd/nexusdock-cli

test:
	go test -v ./...

test-race:
	go test -race -v ./...

vet:
	go vet ./...

install:
	go install ./cmd/nexusdock-cli

clean:
	rm -rf $(BUILD_DIR)
