#!/usr/bin/env node
"use strict";
// 테스트용 fake whisper-cli. 짧은 전사 텍스트를 내고 **즉시 종료**한다.
// (fake-whisper-stream 을 whisper-cli 로 재사용하면 살아남아 고아가 된다)

const marker = process.env.FAKE_CLI_TEXT || "fake precise transcript";
process.stdout.write(`[00:00:00.000 --> 00:00:02.000]   ${marker}\n`, () => process.exit(0));
