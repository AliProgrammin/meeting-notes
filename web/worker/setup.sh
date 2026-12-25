#!/bin/bash
# Makes the speech server on a clean Ubuntu 24.04 ARM64 machine. Save the machine as an image and give it to deploy.py.
set -euo pipefail
apt-get update -q && apt-get install -yq python3-venv
mkdir -p /opt/worker && cd /opt/worker
python3 -m venv .
bin/pip install -q -r "${1:?path of requirements.txt}"
HF_HOME=/opt/worker/hf bin/python -c "from faster_whisper import WhisperModel; WhisperModel(\"large-v3-turbo\", device=\"cpu\", compute_type=\"int8\")"
