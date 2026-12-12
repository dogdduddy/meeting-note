#!/bin/bash
# Cohere Transcribe 2.0 Nano 설치 (Apple Silicon 전용)
#
#   bash tools/setup-cohere.sh
#
# 1. .venv-cohere/ 에 mlx-audio 를 설치한다 (이 프로젝트 전용 파이썬 환경)
# 2. models/cohere-transcribe-2.0-nano-8bit/ 에 모델을 받는다 (약 0.57GB)
#
# 다시 실행해도 된다. 받은 파일은 건너뛴다.
set -euo pipefail
cd "$(dirname "$0")/.."

# 라이브러리와 모델을 같은 조합으로 고정한다. 올릴 때는 둘 다 바꾸고 다시 확인한다.
MLX_AUDIO_VERSION="0.6.10"
MODEL_REPO="mlx-community/cohere-transcribe-2.0-nano-8bit"
MODEL_REVISION="a672c2ff33b580749bd81473b4526a1a0b021e9f"
VENV=".venv-cohere"
MODEL_DIR="models/cohere-transcribe-2.0-nano-8bit"

if [ "$(uname -m)" != "arm64" ]; then
  echo "❌ Apple Silicon(M1 이상) 맥에서만 쓸 수 있습니다." >&2
  exit 1
fi

if command -v uv >/dev/null 2>&1; then
  [ -x "$VENV/bin/python" ] || uv venv --python 3.12 "$VENV"
  uv pip install --python "$VENV/bin/python" "mlx-audio==$MLX_AUDIO_VERSION"
else
  PY=""
  for c in python3.13 python3.12 python3.11 python3; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(sys.version_info < (3, 11))'; then PY="$c"; break; fi
  done
  if [ -z "$PY" ]; then
    echo "❌ 파이썬 3.11 이상이 필요합니다: brew install uv  (또는 brew install python@3.12)" >&2
    exit 1
  fi
  [ -x "$VENV/bin/python" ] || "$PY" -m venv "$VENV"
  "$VENV/bin/python" -m pip install "mlx-audio==$MLX_AUDIO_VERSION"
fi

mkdir -p "$MODEL_DIR"
"$VENV/bin/python" - "$MODEL_REPO" "$MODEL_REVISION" "$MODEL_DIR" <<'PY'
import sys
from huggingface_hub import snapshot_download
repo, revision, target = sys.argv[1:]
snapshot_download(repo, revision=revision, local_dir=target)
PY

echo "✅ 준비됐습니다. 서버를 다시 시작하면 화면에서 Transcribe 2.0 Nano 를 고를 수 있습니다."
