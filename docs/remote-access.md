# 원격 접속 — 동료가 자기 맥 브라우저로 녹음하기

## 구조

```
[브라우저 (내 맥·동료 맥)]                     [서버 맥 · server.js]
 마이크 → 16kHz 모노 PCM (100ms 조각) ──WebSocket──▶ ① part 파일(.f32)에 기록 (lib/recorder.js)
                                                    ② whisper-stream --pcm-stdin 으로 실시간 자막
 ◀── 실시간 자막·상태 ───────────────────────────────
                                      [종료 후] 무결성 검증 → WAV → whisper-cli 정밀 STT → claude 회의록
```

- 녹음 파일은 **서버가** 쓴다. 실시간 자막 프로세스가 죽어도 녹음은 계속되고, 회의 전체는 정밀 STT 가 다시 전사한다.
- 브라우저는 서버가 받았다고 알려준(ack) 조각만 버린다. 연결이 끊기면 최대 10분까지 쌓아 두었다가, 다시 붙으면 이어서 보낸다.
- 브라우저의 에코 제거·잡음 억제·자동 볼륨은 끈다 (화상통화용 처리라 회의실의 먼 목소리를 뭉갤 수 있다).
- 서버는 **한 번에 한 회의만** 녹음한다. 누가 녹음 중이면 다른 사람은 끝날 때까지 시작할 수 없다.
- 브라우저는 https 주소나 `localhost` 에서만 마이크를 허용한다. 와이파이 IP(`http://192.168…`)로는 녹음할 수 없다.

## 누가 무엇을 할 수 있나

| 접속 | 판정 | 할 수 있는 것 |
|---|---|---|
| 서버 맥에서 `http://localhost:3456` | 주인 | 전부 (개인 모드 포함) |
| Cloudflare Access 로그인, 이메일이 `OWNER_EMAIL` | 주인 | 전부 |
| Cloudflare Access 로그인, 다른 이메일 | 멤버 | 회사 모드 녹음·열람, 회의록 다시 만들기 |
| Access 설정 없이 바깥에서 (빠른 터널 등) | 게스트 | 멤버와 같음 |

- 개인 모드 회의와 모드를 알 수 없는 옛 회의는 주인에게만 보인다.
- 녹음 중인 회의를 멈추거나 이어갈 수 있는 사람: 오디오를 보내는 브라우저, 시작한 사람(같은 이메일), 주인.
- 녹음 기기 브라우저가 끊기면 90초 기다린 뒤 일시정지하고, 30분 안에 돌아오지 않으면 자동으로 종료해 후처리한다.

## 환경변수

| 이름 | 기본값 | 뜻 |
|---|---|---|
| `HOST` | `127.0.0.1` | 수신 주소. 바깥 접속은 같은 맥의 cloudflared 가 받아 넘긴다. LAN 에 직접 열려면 `0.0.0.0` (Access 가 없으면 누구나 게스트로 들어온다) |
| `PORT` | `3456` | |
| `OWNER_EMAIL` | (없음) | Access 로그인 시 주인으로 볼 이메일 |
| `CF_ACCESS_TEAM_DOMAIN` | (없음) | 예: `myteam.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | (없음) | Access 애플리케이션의 AUD 태그. 위 둘이 있어야 Access 검증을 켠다 |
| `ALLOWED_ORIGINS` | (없음) | 프록시가 Host 헤더를 바꿀 때 허용할 Origin (쉼표 구분) |
| `SOURCE_GRACE_MS` | `90000` | 녹음 기기 연결이 끊긴 뒤 자동 일시정지까지 |
| `ABANDON_MS` | `1800000` | 일시정지·실패 상태에서 녹음 기기가 돌아오지 않을 때 자동 종료까지 |
| `CLAUDE_SUMMARY` | (켜짐) | `off` 면 자동 회의록과 "회의록 다시 만들기" 를 모두 끈다 |

서버는 `Cf-Access-Authenticated-User-Email` 헤더를 믿지 않고, Cloudflare 가 서명한 JWT(`Cf-Access-Jwt-Assertion` 헤더 또는 `CF_Authorization` 쿠키)만 검증한다.

## 1단계 — 내 맥에서 빠른 터널로 시험

```bash
brew install cloudflared
```

서버를 띄운 상태에서:

```bash
cloudflared tunnel --url http://localhost:3456
```

출력에 나오는 `https://….trycloudflare.com` 주소를 휴대폰이나 동료 맥에서 연다. 게스트로 들어가 회사 모드만 보인다.
주소는 켤 때마다 바뀌고, 주소를 아는 사람은 누구나 들어올 수 있으니 **시험하는 동안만** 켠다.
(빠른 터널의 WebSocket 지원은 공식 문서로 확인하지 못했다 — 실시간 자막이 안 오면 이름 있는 터널로 넘어간다.)

## 2단계 — 남는 맥북(서버 맥)으로 옮기기

- 조건: Apple Silicon, macOS 15 이상 (저장소의 `build/bin` 바이너리가 arm64 · minos 15.0)
- `brew install node ffmpeg sdl2 cloudflared` — whisper-stream 은 마이크를 안 써도 SDL2 라이브러리에 링크돼 있어 없으면 실행되지 않는다
- claude CLI 설치 후 회의록용 계정으로 로그인
- **Google Drive 밖에** `git clone` 후 `npm install` — Drive 동기화가 실행 비트를 떨어뜨린 적이 있다
- `models/` 는 git 에 없다 → 따로 복사
- 잠자기 끄기, 서버·cloudflared 가 로그인 시 자동 실행되도록 설정
- 서버는 서버 맥에서만 띄운다 (두 맥이 같은 `meetings/` 를 쓰면 충돌한다)

## 3단계 — 고정 주소와 로그인 (도메인 필요)

1. 도메인을 Cloudflare 에 연결한다.
2. Zero Trust 대시보드 → Networks → Tunnels 에서 터널을 만들고, 서버 맥에 안내된 설치 명령을 실행한다.
   Public hostname 을 `meeting.<도메인>` → `http://localhost:3456` 으로 연결한다.
3. Access → Applications → Self-hosted 로 같은 주소를 등록한다. 정책은 동료 이메일 허용, 로그인은 One-time PIN.
4. 서버 환경변수: `OWNER_EMAIL=<내 이메일>`, `CF_ACCESS_TEAM_DOMAIN=<팀>.cloudflareaccess.com`, `CF_ACCESS_AUD=<애플리케이션 AUD 태그>`
5. 서버 기동 배너의 "원격 로그인" 줄이 Cloudflare Access 로 바뀌었는지 확인한다.

회의 음성은 Cloudflare 를 거쳐 서버 맥으로 온다 (TLS 는 Cloudflare 에서 한 번 풀린다). 회사 보안 규정에서 허용되는지 먼저 확인한다.
