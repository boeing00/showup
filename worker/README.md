# Show Up 게이트 알림 서버

인천 출발 편마다 **STD 3시간 30분 전**에 출발 게이트를 휴대폰 푸시로 알립니다.
게이트가 아직 없으면 "미배정"과 함께 같은 편의 최근 3일 게이트를 참고로 알리고, 배정되거나 바뀌면 STD 30분 전까지 다시 알립니다.

- 서버: Cloudflare Workers (무료 요금제로 충분)
- 데이터: 공공데이터포털 인천국제공항공사 출발편 API
- 저장하는 것: 휴대폰 푸시 주소, 인천 출발 편명·STD·도착지. 비행 1시간 뒤 자동 삭제.

## 설치 (Cloudflare 대시보드, 10분)

1. **Worker 만들기**
   dash.cloudflare.com → Workers & Pages → Create → Worker → 이름 `showup-gate` → Deploy.
   그다음 **Edit code**를 누르고, 기존 코드를 모두 지운 뒤 `worker.js` 내용을 붙여넣고 **Deploy**를 누릅니다.

2. **KV 저장소 연결**
   Storage & Databases → KV → Create namespace → 이름 `showup`.
   Worker `showup-gate` → Settings → Bindings → Add → KV namespace를 고르고,
   Variable name에 **`SHOWUP_KV`**, Namespace에 `showup`을 넣습니다.

3. **API 인증키 넣기**
   Worker → Settings → Variables and Secrets → Add → Type **Secret**, Name **`API_KEY`**.
   Value에는 공공데이터포털 마이페이지 > "여객기 운항 현황 상세 조회 서비스"의 **일반 인증키(Decoding)**를 넣습니다.
   이 키는 채팅이나 코드에 붙여넣지 마세요.

4. **5분마다 실행**
   Worker → Settings → Trigger Events (Cron Triggers) → Add → `*/5 * * * *`.

5. **연결 확인**
   브라우저에서 `https://showup-gate.<계정이름>.workers.dev/test?flight=OZ102` 를 엽니다.
   편명은 오늘 인천에서 출발하는 아무 편이나 쓰면 됩니다.
   `count`가 1 이상이고 `gatenumber` 같은 항목이 보이면 성공입니다.
   오류가 나오면 그 화면을 그대로 알려 주세요.

6. **웹앱에 서버 주소 넣기**
   `index.html`의 `const PUSH_SERVER = '';` 에 위 주소(`https://showup-gate.<계정이름>.workers.dev`)를 넣고 배포합니다.
   주소가 들어가야 [🔔 게이트 알림] 버튼이 나타납니다.

## 사용

- **안드로이드**: Chrome에서 웹앱을 열고 PDF를 올린 뒤 [🔔 게이트 알림] → 알림 허용.
- **아이폰** (iOS 16.4 이상): Safari 공유 버튼 → **홈 화면에 추가** → 홈 화면 아이콘으로 열기 → PDF 올리기 → [🔔 게이트 알림] → 허용.
  홈 화면에 추가하지 않은 Safari 탭에서는 알림을 받을 수 없습니다.
- 처음 등록하면 테스트 알림이 바로 한 번 옵니다.
- 다음 달 로스터를 올리고 다시 누르면 그 달 편이 추가됩니다. 같은 달을 다시 올리면 그 달 목록을 새 로스터로 바꿉니다.

## 알림 기록 보기

기록에는 등록된 편 정보가 들어 있어 공개 주소로는 볼 수 없습니다.
Cloudflare에 로그인 → Storage & databases → Workers KV → `showup` → KV Pairs에서 확인합니다.

- `sub:`로 시작하는 줄: 등록된 휴대폰 한 대와 편 목록.
- `log:날짜` 줄: 등록(subscribe), 첫 알림(first), 게이트 배정(assigned), 변경(change), 결항(cancelled), 운항정보 없음(not-found), API 오류(api-error), 테스트(testpush) 기록.
  `push`가 201이면 구글·애플 푸시 서버가 받은 것이고, 오류면 5분 뒤 다시 보냅니다.
- 기록은 14일 뒤 자동 삭제됩니다.

## 사용 현황

`https://showup-gate.<계정이름>.workers.dev/stats` 에서 합계 숫자만 볼 수 있습니다. 한 시간마다 갱신됩니다.

- `devices`: 그 달에 앱을 연 기기(브라우저) 수. `installed`: 그중 홈 화면에 설치한 앱으로 연 기기 수.
- `days`: 날짜별 사용 기기 수. `gateAlerts`: 지금 게이트 알림이 등록된 기기 수.
- 기기마다 무작위 번호 하나만 저장하고 IP, 이름, 스케줄은 저장하지 않습니다.

## 다른 API를 신청했다면

Worker Settings → Variables에 `API_URL`(일반 텍스트)을 추가하고, 신청한 API의 출발편 조회 주소를 넣습니다.
응답 항목 이름이 다르면 `worker.js`의 `lookupFlight`를 맞춰야 합니다. `/test` 결과를 보면 알 수 있습니다.
