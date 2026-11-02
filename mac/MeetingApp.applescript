-- 회의록 맥 앱 (stay-open 애플릿). tools/build-mac-app.sh 가 __…__ 자리를 채워 컴파일한다.
--
--   실행        서버가 없으면 띄우고 브라우저로 연다
--   Dock 클릭   브라우저로 다시 연다
--   ⌘Q         이 앱이 띄운 서버를 내린다 (녹음·후처리·회의록 작성 중이면 먼저 묻는다)
--
-- 서버를 이 앱의 자식으로 띄우므로 마이크 권한은 이 앱 이름으로 한 번 묻는다.

property appDir : "__APP_DIR__"
property nodeBin : "__NODE_BIN__"
property serverPort : "__PORT__"
property logFile : "__LOG_FILE__"

global serverPid

on run
	set serverPid to ""
	if not serverAlive() then startServer()
	openUI()
end run

on reopen
	if not serverAlive() then startServer()
	openUI()
end reopen

on quit
	if serverPid is not "" then
		if serverBusy() then
			set answer to button returned of (display dialog "녹음이나 후처리, 회의록 작성이 진행 중입니다." & return & "지금 종료하면 진행 중인 작업이 중단됩니다." buttons {"종료", "계속 실행"} default button "계속 실행" with icon caution)
			if answer is "계속 실행" then return
		end if
		-- 서버는 SIGTERM 을 받으면 자식(whisper·claude)을 정리하고 내려간다
		do shell script "kill -TERM " & serverPid & " 2>/dev/null; true"
	end if
	continue quit
end quit

on statusURL()
	return "http://localhost:" & serverPort & "/api/status"
end statusURL

on serverAlive()
	try
		do shell script "curl -fs --max-time 2 -o /dev/null " & quoted form of statusURL()
		return true
	on error
		return false
	end try
end serverAlive

on serverBusy()
	try
		set statusJson to do shell script "curl -fs --max-time 2 " & quoted form of statusURL()
	on error
		return false
	end try
	if statusJson contains "\"summarizing\":true" then return true
	repeat with busyState in {"preparing", "recording", "pausing", "paused", "stopping", "processing"}
		if statusJson contains ("\"state\":\"" & busyState & "\"") then return true
	end repeat
	return false
end serverBusy

on startServer()
	-- do shell script 의 PATH 는 /usr/bin:/bin 뿐이다. 서버가 부르는 ffmpeg 등을 찾을 수 있게 넓힌다.
	set nodeDir to do shell script "dirname " & quoted form of nodeBin
	set cmd to "mkdir -p \"$(dirname " & quoted form of logFile & ")\"; " & ¬
		"cd " & quoted form of appDir & " && " & ¬
		"export PATH=" & quoted form of nodeDir & ":/opt/homebrew/bin:/usr/local/bin:$PATH PORT=" & serverPort & "; " & ¬
		"echo \"--- $(date '+%F %T') 앱에서 시작\" >> " & quoted form of logFile & "; " & ¬
		"nohup " & quoted form of nodeBin & " server.js >> " & quoted form of logFile & " 2>&1 & echo $!"
	set serverPid to do shell script cmd

	repeat 40 times
		delay 0.5
		if serverAlive() then return
	end repeat

	set tailLog to do shell script "tail -n 15 " & quoted form of logFile & " 2>/dev/null; true"
	display dialog "서버가 20초 안에 뜨지 않았습니다." & return & return & tailLog buttons {"확인"} default button 1 with icon stop
	set serverPid to ""
end startServer

on openUI()
	open location "http://localhost:" & serverPort
end openUI
