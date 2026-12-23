.PHONY: check build publish

check:
	uv run --locked prek run --all-files
	uv run --locked pytest -q

build:
	uv build --clear --no-sources

publish: build
	uv publish
