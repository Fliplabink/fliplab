# Build context: repository root. CPU image for the demo models. GPU miners add EXTRAS=gpu and a CUDA base image.
ARG BASE=python:3.12-slim
FROM ${BASE}
ARG EXTRAS=
WORKDIR /app
COPY packages/sdk-py packages/sdk-py
COPY miner/miner-node miner/miner-node
RUN pip install --no-cache-dir ./packages/sdk-py "./miner/miner-node${EXTRAS:+[$EXTRAS]}" \
 && useradd --create-home miner && mkdir /data && chown miner /data
USER miner
ENV DATA_DIR=/data
CMD ["infer-miner", "run"]
