# meeting-note — 회의 녹음 → 실시간 자막 → 회의록

브라우저로 회의를 녹음하면, 서버 맥이 실시간 자막을 띄우고 회의가 끝나면 정밀 전사와 회의록(`summary.md`)까지 자동으로 만든다.
음성 인식은 전부 서버 맥 안에서(whisper.cpp) 돌고, 회의록 작성만 Claude 개인 구독(Claude Code CLI)을 쓴다.

- 같은 회사 동료도 자기 맥 브라우저에서 접속해 녹음한다. 설치할 것은 없다.
- 주소는 Cloudflare 터널로 연 `https://…` 하나다. 이메일 로그인(Cloudflare Access)으로 사람을 구분한다.
- 회의마다 참석자를 기록한다(사람 명부 `people.json` 자동완성).
- **회사 모드 / 개인 모드:** 개인 모드 회의는 서버 주인만 녹음하고 열람한다.

---

## 1. 어떻게 돌아가나

```
[브라우저 (내 맥 · 동료 맥)]                          [서버 맥 · node server.js]
 마이크 → 16kHz 모노 PCM, 100ms 조각 ──WebSocket──▶ ① 녹음 파일(.f32)에 기록           lib/recorder.js
                                                     ② whisper-stream --pcm-stdin       실시간 자막
 ◀── 실시간 자막 · 상태 ─────────────────────────────
                                      [종료 후] 무결성 검사 → WAV(ffmpeg) → whisper-cli 정밀 전사
                                               → claude -p 로 회의록 summary.md
```

- **녹음 파일은 서버가 쓴다.** 실시간 자막 프로세스가 죽어도 녹음은 계속된다. 회의 전체는 종료 후 정밀 전사가 다시 읽는다.
- **끊김 대비:** 브라우저는 서버가 받았다고 알려준(ack) 조각만 지우고, 연결이 끊기면 최대 10분까지 모아 뒀다가 다시 연결되면 이어서 보낸다.
- 녹음 기기 연결이 90초 넘게 끊기면 자동 일시정지, 30분이 지나면 자동 종료 후 후처리한다.
- 서버는 **한 번에 한 회의만** 녹음한다.
- 브라우저는 `https` 주소나 `localhost`에서만 마이크를 열어 준다. 와이파이 IP(`http://192.168…`)로는 녹음할 수 없다. 그래서 Cloudflare 터널이 필요하다.

### 저장소 구성

| 경로 | 내용 |
|---|---|
| `server.js` | Express + WebSocket 서버. 세션 상태, 녹음 수신, 후처리, API |
| `lib/recorder.js` | 받은 PCM 을 파일에 쓰고 신호 통계(무음·끊김)를 낸다 |
| `lib/access.js` | 접속자 판정 (주인 / 멤버 / 게스트), Cloudflare Access JWT 검증 |
| `lib/capture.js` | 녹음 무결성 판정, f32 → WAV 변환 |
| `lib/claude-summary.js` | `claude -p` 로 회의록 생성 (도구·MCP 모두 끔) |
| `lib/people.js` | 사람 명부와 회의 참석자 |
| `public/` | 웹 화면 (`index.html`), 브라우저 녹음 (`capture.js`, `capture-worklet.js`) |
| `build/bin/` | 패치한 whisper.cpp 바이너리 (`whisper-stream`, `whisper-cli`) — Apple Silicon, macOS 15 이상 |
| `patches/` | whisper.cpp 패치와 다시 빌드하는 방법 |
| `prompts/meeting-summary.md` | 회의록 양식 |
| `summarize.js` | 지난 회의의 회의록을 손으로 다시 만들 때 |
| `test/` | `npm test` — 가짜 whisper·claude 로 도는 단위·통합 테스트 |
| `docs/remote-access.md` | 접속 권한 규칙과 환경변수 상세 |
| `PLAN.md` | 설계 기록 |

git 에 **들어가지 않는 것**: `models/`(whisper 모델), `meetings/`(녹음·회의록), `people.json`(동료 실명).

### 회의 폴더 (`meetings/<날짜_시각>/`)

| 파일 | 내용 |
|---|---|
| `full.wav`, `part_000.wav` … | 녹음 원본 (16kHz 16bit 모노, 1시간에 약 115MB × 2) |
| `realtime.txt`, `part_*.observations.jsonl` | 실시간 자막 |
| `precise.txt`, `merged.txt` | 정밀 전사 |
| `summary.md` | 회의록 |
| `meta.json` | 모드, 시작한 사람, 참석자 |
| `capture_report.json` | 녹음 무결성 보고 (끊김·누락 구간) |

---

## 2. 서버 맥 설치 (처음 한 번)

**조건:** Apple Silicon 맥, macOS 15 이상, 관리자 계정. 아래는 터미널 기준이다.

### 2-1. 필요한 프로그램

[Homebrew](https://brew.sh) 가 없으면 먼저 설치한다.

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```

```bash
brew install git node ffmpeg sdl2 cloudflared
```

- `ffmpeg` — 녹음을 WAV 로 바꾸고 합친다.
- `sdl2` — `whisper-stream` 이 마이크를 쓰지 않아도 이 라이브러리에 링크돼 있어서, 없으면 실행 자체가 안 된다.
- `cloudflared` — 바깥 접속용 터널.

### 2-2. 내려받기

**Google Drive·iCloud 폴더 밖**에 둔다. 동기화 폴더에서는 실행 권한이 빠지거나 녹음 쓰기가 느려진 적이 있다.

```bash
git clone https://github.com/dogdduddy/meeting-note.git ~/meeting-app
```

```bash
cd ~/meeting-app && npm ci
```

### 2-3. whisper 모델 (약 1GB)

```bash
mkdir -p ~/meeting-app/models && cd ~/meeting-app/models && curl -L -o ggml-small.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin && curl -L -o ggml-large-v3-turbo-q5_0.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
```

| 파일 | 크기 | 쓰임 |
|---|---|---|
| `ggml-small.bin` | 465MB | 실시간 자막 |
| `ggml-large-v3-turbo-q5_0.bin` | 547MB | 종료 후 정밀 전사 |

### 2-4. 사람 명부

```bash
cd ~/meeting-app && cp people.example.json people.json
```

`people.json` 에 동료 이름과 별칭을 적는다. 서버가 요청마다 다시 읽으므로 고친 뒤 재시작할 필요가 없다.

### 2-5. 회의록 — Claude 개인 구독 연결

회의록은 API 키가 아니라 **이 맥에 로그인한 Claude Code 구독**(Pro/Max)으로 만든다.

1. Claude Code CLI 설치:

   ```bash
   curl -fsSL https://claude.ai/install.sh | bash
   ```

   (Homebrew 를 쓰려면 `brew install --cask claude-code`. 서버는 `~/.local/bin/claude`, `/opt/homebrew/bin/claude` 를 알아서 찾는다.)

2. 로그인 — `claude` 를 실행하고, 로그인 방식에서 **구독 계정(Claude account with subscription)** 을 고른 뒤 브라우저에서 승인한다. 끝나면 `/exit`.

   ```bash
   claude
   ```

3. 동작 확인 — 한 줄 대답이 나오면 된다.

   ```bash
   echo "한 줄로 인사해줘" | claude -p --model claude-opus-5-5
   ```

알아둘 것:

- **`ANTHROPIC_API_KEY` 환경변수를 두지 않는다.** 있으면 구독 대신 API 요금으로 청구된다.
- 기본 모델은 `claude-opus-5-5` 다. 구독 플랜에서 쓸 수 없으면 서버 환경변수 `CLAUDE_SUMMARY_MODEL` 로 바꾼다 (예: `claude-sonnet-5-5`).
- 회의록 생성은 **도구와 MCP 커넥터를 모두 끈 채** 실행된다(`--tools "" --strict-mcp-config`). 이 계정에 노션 같은 커넥터를 연결해 두어도 회의 내용이 거기로 가지 않는다.
- 동료가 녹음한 회의도 이 계정으로 회의록을 만든다. 사용량은 구독 한도에서 빠진다.
- 회의록을 끄려면 `CLAUDE_SUMMARY=off`.

### 2-6. 실행 확인

```bash
cd ~/meeting-app && npm test
```

가짜 whisper·claude 로 돌기 때문에 모델이나 로그인 없이도 통과해야 한다.

```bash
cd ~/meeting-app && npm start
```

시작 배너에서 `whisper-cli`, `whisper-stream`, `Model(정밀)`, `Model(실시간)` 이 모두 ✅ 인지 본다.
서버 맥의 Chrome 에서 `http://localhost:3456` 을 열고 녹음 시작 → 마이크 허용 → 30초쯤 말하기 → 종료.
정밀 전사가 끝나고 회의록 탭에 내용이 채워지면 성공이다. 확인했으면 `Ctrl+C` 로 끈다.

### 2-7. 상시 실행

**잠자기 끄기** — 전원 연결 상태에서 잠들지 않게 한다. 노트북 덮개는 열어 둔다(외부 모니터 없이 닫으면 잠든다).

```bash
sudo pmset -c sleep 0 disksleep 0
```

재부팅 뒤 서버가 뜨려면 이 계정으로 로그인돼 있어야 한다. 시스템 설정 → 사용자 및 그룹 → 자동 로그인을 켠다(FileVault 가 켜져 있으면 쓸 수 없다. 그때는 재부팅 후 한 번 로그인한다).

**서버 자동 실행 (LaunchAgent)** — 로그인하면 서버가 뜨고, 죽으면 다시 뜬다. Cloudflare Access 를 아직 만들지 않았다면 `OWNER_EMAIL`·`CF_ACCESS_*` 세 줄은 그대로 두었다가 3-2 를 마친 뒤 채운다.

```bash
mkdir -p ~/Library/Logs/meeting-app && cat > ~/Library/LaunchAgents/com.meeting-app.server.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.meeting-app.server</string>
  <key>ProgramArguments</key>
  <array><string>$(command -v node)</string><string>server.js</string></array>
  <key>WorkingDirectory</key><string>$HOME/meeting-app</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>$HOME</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>OWNER_EMAIL</key><string></string>
    <key>CF_ACCESS_TEAM_DOMAIN</key><string></string>
    <key>CF_ACCESS_AUD</key><string></string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/meeting-app/server.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/meeting-app/server.log</string>
</dict>
</plist>
EOF
```

켜기:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.meeting-app.server.plist
```

재시작 (코드 업데이트 후):

```bash
launchctl kickstart -k gui/$(id -u)/com.meeting-app.server
```

끄기 (plist 를 고쳤으면 끄고 다시 켠다):

```bash
launchctl bootout gui/$(id -u)/com.meeting-app.server
```

로그:

```bash
tail -f ~/Library/Logs/meeting-app/server.log
```

- 서버는 기본으로 이 맥(`127.0.0.1`)에서 오는 접속만 받는다. 바깥 접속은 같은 맥의 cloudflared 가 받아 넘긴다.
- LaunchAgent 가 켜져 있는 동안 `npm start` 를 따로 띄우면 포트가 겹친다. 손으로 띄울 때는 먼저 끈다.

---

## 3. Cloudflare — 바깥에서 접속하기

### 3-1. 빠른 터널로 시험 (도메인·계정 불필요)

서버가 떠 있는 상태에서:

```bash
cloudflared tunnel --url http://localhost:3456
```

출력에 나온 `https://<임의>.trycloudflare.com` 주소를 휴대폰이나 동료 맥에서 연다.

- 로그인이 없으니 모두 **게스트**로 들어온다(회사 모드만 보인다).
- 주소는 켤 때마다 바뀌고, 주소를 아는 사람은 누구나 들어올 수 있다. **시험하는 동안만** 켜고 `Ctrl+C` 로 끈다.
- 실시간 자막이 오지 않으면(빠른 터널의 WebSocket 지원은 공식 문서로 확인하지 못했다) 3-2 로 넘어간다.

### 3-2. 고정 주소 + 이메일 로그인 (도메인 필요, 그 외 무료)

Cloudflare 계정과 도메인(연 1만 5천원 안팎)이 필요하다. Tunnel 과 Access(50명까지)는 무료다.

1. **도메인 연결** — Cloudflare 대시보드에서 도메인을 추가하고, 도메인 등록 업체의 네임서버를 Cloudflare 가 알려준 값으로 바꾼다.
   (Cloudflare Registrar 에서 도메인을 사면 이 단계가 필요 없다.)
2. **터널 만들기** — Zero Trust 대시보드 → Networks → Tunnels → Create a tunnel → Cloudflared → 이름 입력.
   화면에 나오는 설치 명령 중 서비스 설치 줄을 서버 맥에서 실행한다. 부팅할 때 자동으로 뜨는 서비스로 설치된다.

   ```bash
   sudo cloudflared service install <대시보드에 나온 토큰>
   ```

3. **주소 연결** — 같은 터널의 Public hostname(대시보드에 따라 Published application routes)에서
   `meeting.<도메인>` → Service `HTTP`, URL `localhost:3456` 으로 추가한다.
4. **로그인 붙이기** — Zero Trust → Access → Applications → Add an application → Self-hosted.
   - Application domain: `meeting.<도메인>`
   - Policy: Action **Allow**, Include → **Emails** 에 동료 이메일들 (회사 도메인 전체를 허용하려면 *Emails ending in*)
   - Login methods: **One-time PIN** (이메일로 받는 6자리 코드)
   - 저장 후 애플리케이션 화면의 **Application Audience (AUD) Tag** 를 복사해 둔다.
   - 팀 도메인(`<팀>.cloudflareaccess.com`)은 Zero Trust → Settings 에서 확인한다.
5. **서버에 알려 주기** — `~/Library/LaunchAgents/com.meeting-app.server.plist` 의 빈칸을 채운다.

   | 키 | 값 |
   |---|---|
   | `OWNER_EMAIL` | 내 이메일 (이 이메일로 로그인하면 주인) |
   | `CF_ACCESS_TEAM_DOMAIN` | `<팀>.cloudflareaccess.com` |
   | `CF_ACCESS_AUD` | 4번에서 복사한 AUD 태그 |

   그다음 서버를 끄고 다시 켠다(`launchctl bootout …` → `launchctl bootstrap …`).
6. **확인** — 로그 첫 부분 배너의 `원격 로그인:` 줄이 `Cloudflare Access (https://<팀>.cloudflareaccess.com)` 로, `서버 주인:` 줄이 내 이메일로 바뀌었는지 본다.

| 접속 | 판정 | 할 수 있는 것 |
|---|---|---|
| 서버 맥에서 `http://localhost:3456` | 주인 | 전부 (개인 모드 포함) |
| Access 로그인, 이메일이 `OWNER_EMAIL` | 주인 | 전부 |
| Access 로그인, 다른 이메일 | 멤버 | 회사 모드 녹음·열람, 회의록 다시 만들기 |
| Access 없이 바깥에서 (빠른 터널) | 게스트 | 멤버와 같음 |

서버는 Cloudflare 가 서명한 JWT 만 믿고, 이메일 헤더만 따로 보내는 요청은 신원으로 인정하지 않는다. 상세 규칙은 [docs/remote-access.md](docs/remote-access.md).

> 회의 음성은 Cloudflare 를 거쳐 서버 맥으로 온다(TLS 가 Cloudflare 에서 한 번 풀린다). 회사 보안 규정에서 허용되는지 먼저 확인한다.

---

## 4. 테스트 순서

| 단계 | 어디서 | 확인할 것 |
|---|---|---|
| 1 | 서버 맥 | `npm test` 통과 |
| 2 | 서버 맥 Chrome, `http://localhost:3456` | 녹음 → 실시간 자막 → 종료 → 정밀 전사 → 회의록 |
| 3 | 휴대폰, 빠른 터널 주소 | 화면이 열리고 게스트로 표시된다, 회사 모드로 짧게 녹음된다 |
| 4 | 동료 맥 Chrome, `https://meeting.<도메인>` | 이메일 코드 로그인 → 상단에 동료 이메일, 개인 모드 버튼이 없다, 녹음과 회의록이 된다 |
| 5 | 내 맥 Chrome, 같은 주소 | 내 이메일로 로그인 → 주인, 개인 모드가 보인다 |
| 6 | 녹음 중 새로고침 | "녹음 이어가기" 버튼으로 이어진다, 회의 보고서에 끊긴 구간이 남는다 |
| 7 | 동료가 녹음 중일 때 다른 사람 | 시작 버튼이 막히고, 녹음 중이라는 안내가 보인다 |

- Chrome 을 권장한다. Safari 는 시험하지 않았다.
- 녹음하는 브라우저 탭은 닫지 않는다. 다른 탭으로 옮기는 것은 괜찮다.

---

## 5. 업데이트

```bash
cd ~/meeting-app && git pull && npm ci && launchctl kickstart -k gui/$(id -u)/com.meeting-app.server
```

녹음이나 후처리 중이 아닐 때 한다(재시작하면 진행 중인 회의가 끊긴다).

---

## 6. 백업과 다른 맥으로 옮기기

### 무엇을 챙기나

| 대상 | 위치 | git 에 있나 | 비고 |
|---|---|---|---|
| 녹음·전사·회의록 | `~/meeting-app/meetings/` | ✗ | **반드시 백업.** 1시간 회의에 약 230MB |
| 사람 명부 | `~/meeting-app/people.json` | ✗ | **반드시 백업** |
| 서버 설정 (환경변수) | `~/Library/LaunchAgents/com.meeting-app.server.plist` | ✗ | AUD 태그 등. 대시보드에서 다시 볼 수 있다 |
| whisper 모델 | `~/meeting-app/models/` | ✗ | 다시 내려받으면 된다 (2-3) |
| Claude 로그인 | 키체인 | ✗ | 맥마다 다시 로그인 (2-5) |
| 터널 | Cloudflare 대시보드 | — | 토큰은 대시보드에서 다시 받는다 |

### 백업

녹음 중이 아닐 때, 날짜를 붙인 묶음 파일 하나로 만든다(오디오는 압축이 거의 안 되므로 tar 만 쓴다):

```bash
cd ~/meeting-app && tar -cf ~/Desktop/meeting-backup-$(date +%Y%m%d).tar meetings people.json
```

외장 디스크나 다른 폴더로 주기적으로 복사해 두려면(새 파일만 더해지고 지워지지는 않는다):

```bash
rsync -a ~/meeting-app/meetings ~/meeting-app/people.json "/Volumes/<외장디스크>/meeting-app-backup/"
```

`meetings/` 를 서버가 직접 Google Drive 폴더에 쓰게 하지는 않는다(녹음 중 쓰기가 느려질 수 있다). 백업 사본만 Drive 로 복사한다.

### 복원

```bash
tar -xf ~/Desktop/meeting-backup-YYYYMMDD.tar -C ~/meeting-app
```

### 다른 맥으로 서버 옮기기

1. 새 맥에 **2장 설치**를 2-6 까지 한다 (Claude 로그인 포함).
2. 옛 서버를 끈다. 녹음·후처리 중이 아닌지 먼저 화면에서 확인한다.

   ```bash
   launchctl bootout gui/$(id -u)/com.meeting-app.server
   ```

3. 데이터를 옮긴다. 묶음 파일을 외장 디스크·AirDrop 으로 옮겨 복원하거나, 새 맥에서 원격 로그인(시스템 설정 → 일반 → 공유)을 켜고 옛 맥에서 바로 보낸다:

   ```bash
   rsync -ah --progress ~/meeting-app/meetings ~/meeting-app/people.json <새맥사용자>@<새맥이름>.local:~/meeting-app/
   ```

4. 옛 맥의 `~/Library/LaunchAgents/com.meeting-app.server.plist` 를 새 맥 같은 위치로 복사한다. 사용자 이름이 다르면 안의 경로를 고친다(또는 2-7 의 명령으로 새로 만들고 값만 옮긴다). 그다음 새 맥에서 `launchctl bootstrap …` 으로 켠다.
5. 터널을 새 맥으로 옮긴다. 새 맥에서 대시보드의 같은 터널 토큰으로 설치하고, 옛 맥에서는 지운다. 주소는 그대로 유지된다.

   ```bash
   sudo cloudflared service install <같은 터널 토큰>
   ```

   ```bash
   sudo cloudflared service uninstall
   ```

6. **4장 테스트** 2·4번으로 확인한다. 회의 목록에 옛 회의가 보여야 한다.

두 맥에서 서버를 동시에 켜서 같은 `meetings/` 를 쓰지 않는다.

---

## 7. 문제 해결

| 증상 | 원인 · 해결 |
|---|---|
| `Library not loaded: …libSDL2…` | `brew install sdl2` |
| 배너에 `whisper-cli ❌` / 권한 오류 | 저장소가 동기화 폴더에 있거나 실행 비트가 빠짐 → `chmod +x ~/meeting-app/build/bin/*` (서버도 시작할 때 복구를 시도한다) |
| 배너에 `Model ❌` | 2-3 모델 파일 이름·위치 확인 |
| "마이크를 열 수 없습니다" | `https` 주소나 `localhost` 로 열었는지, 브라우저 주소창의 마이크 권한 확인 |
| 회의록이 안 생긴다 | 서버 맥 터미널에서 `claude` 를 실행해 로그인 상태 확인, `ANTHROPIC_API_KEY` 가 없는지 확인, 로그의 `Claude 회의록` 줄 확인. 화면의 "회의록 다시 만들기" 로 다시 시도 |
| 동료가 이메일 코드를 받지 못하거나 Cloudflare 차단 화면이 뜬다 | Access 정책(3-2 의 4번)에 그 이메일이 있는지 |
| 로그인은 됐는데 "접속 권한이 없습니다"(401) | 서버의 `CF_ACCESS_AUD`·`CF_ACCESS_TEAM_DOMAIN` 이 대시보드 값과 같은지 |
| 실시간 자막만 안 나온다 | 녹음은 계속된다. 종료 후 정밀 전사로 채워진다. 로그의 `whisper-stream` 줄 확인 |
| 다른 맥에서 바이너리가 안 돈다 | Intel 맥이나 macOS 14 이하. `patches/README.md` 대로 whisper.cpp 를 그 맥에서 다시 빌드 |

---

## 부록 — 환경변수

LaunchAgent plist 의 `EnvironmentVariables` 나 `npm start` 앞에 둔다.

| 이름 | 기본값 | 뜻 |
|---|---|---|
| `PORT` | `3456` | |
| `HOST` | `127.0.0.1` | 수신 주소. `0.0.0.0` 이면 LAN 에 직접 열린다(권장하지 않음) |
| `OWNER_EMAIL` | — | Access 로그인 시 주인으로 볼 이메일 |
| `CF_ACCESS_TEAM_DOMAIN` | — | `<팀>.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | — | Access 애플리케이션 AUD 태그. 팀 도메인과 함께 있어야 로그인 검증이 켜진다 |
| `ALLOWED_ORIGINS` | — | 프록시가 Host 헤더를 바꿀 때 허용할 Origin (쉼표 구분) |
| `CLAUDE_SUMMARY` | 켜짐 | `off` 면 자동 회의록과 "회의록 다시 만들기" 를 끈다 |
| `CLAUDE_SUMMARY_MODEL` | `claude-opus-5-5` | 회의록 모델 |
| `CLAUDE_BIN` | 자동 탐색 | claude CLI 경로 |
| `MEETINGS_DIR` | `meetings` | 회의 폴더 위치 |
| `PEOPLE_FILE` | `people.json` | 사람 명부 위치 |
| `STREAM_MODEL_PATH` | `models/ggml-small.bin` | 실시간 자막 모델 |
| `CLI_MODEL_PATH` | `models/ggml-large-v3-turbo-q5_0.bin` | 정밀 전사 모델 |
| `SOURCE_GRACE_MS` | `90000` | 녹음 기기 연결이 끊긴 뒤 자동 일시정지까지 |
| `ABANDON_MS` | `1800000` | 녹음 기기가 돌아오지 않을 때 자동 종료까지 |

## 부록 — 내 맥에서 혼자 쓸 때

서버 맥 없이 이 맥에서 바로 쓰려면 맥 앱을 만든다. 앱을 열면 서버를 띄우고 브라우저를 열며, ⌘Q 로 서버를 내린다.

```bash
bash tools/build-mac-app.sh
```

서버 맥을 쓰기 시작한 뒤 이 앱으로 녹음하면 그 회의는 이 맥에만 저장되고, 서버 맥 목록에는 보이지 않는다.
