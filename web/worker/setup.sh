#!/bin/bash
# Prepares the speech server. Run it as root on a clean Ubuntu 24.04 ARM64 machine, then save the machine as an image.
#   setup.sh <requirements.txt> <address to upload worker.tar to>
# The model and the libraries do not stay in the image: a new disk is slow at first (90 seconds for the model). Each
# server copies worker.tar from the bucket into its memory, which takes some seconds.
set -euo pipefail
apt-get update -q && apt-get install -yq python3-venv
python3 -m venv /opt/make && /opt/make/bin/pip install -q -r "$1"
HF_HOME=/opt/make/hf /opt/make/bin/python -c "from faster_whisper import download_model; download_model(\"large-v3-turbo\", output_dir=\"/opt/make/model\")"
mkdir /opt/tar && cp -r /opt/make/lib/python3.12/site-packages /opt/tar/lib && mv /opt/make/model /opt/tar/model
tar cf /opt/worker.tar -C /opt/tar lib model
curl -fsS -T /opt/worker.tar "$2"
curl -fsSL https://github.com/peak/s5cmd/releases/download/v2.3.0/s5cmd_2.3.0_Linux-arm64.tar.gz | tar xz -C /usr/local/bin s5cmd
rm -rf /opt/make /opt/tar /opt/worker.tar
# The start script of deploy.py is in the user data. Cloud-init would run it late, so this service runs it early.
printf "%s\n" "T=\$(curl -sf -X PUT -H \"X-aws-ec2-metadata-token-ttl-seconds: 300\" --retry 9 --retry-all-errors --retry-delay 1 http://169.254.169.254/latest/api/token)" \
  "curl -sf -H \"X-aws-ec2-metadata-token: \$T\" http://169.254.169.254/latest/user-data | bash" > /opt/start.sh
printf "%s\n" "[Unit]" "Wants=network-online.target" "After=network-online.target" "[Service]" "ExecStart=/bin/bash /opt/start.sh" \
  "[Install]" "WantedBy=multi-user.target" > /etc/systemd/system/worker.service
systemctl daemon-reload && systemctl enable worker.service
systemctl disable --now snapd.service snapd.socket unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer || true
cloud-init clean && sync
echo SETUP-DONE
