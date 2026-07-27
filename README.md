# 하리산업 이카운트 API 프록시 서버

거래처 주문 시스템(hari-order-v4.html)이 이카운트 API 인증키를 직접 들고 있지 않도록,
이 서버가 인증키를 안전하게 보관하고 대신 이카운트 API를 호출합니다.

```
브라우저(거래처/관리자 화면) → 이 프록시 서버 → 이카운트 OAPI
```

## 0. 터미널 명령어가 어려우신 경우 (윈도우, 더블클릭만으로 설치)

이 폴더 안에 있는 두 개의 파일을 순서대로 더블클릭하시면 됩니다.

1. **`설치.bat`** 더블클릭 → 자동으로 Node.js 설치 여부 확인 → 필요한 패키지 설치까지 진행됩니다.
   (검은 창이 뜨고 진행 상황이 나옵니다. 다 끝나면 아무 키나 눌러서 닫으면 됩니다.)
2. 설치가 끝나면 폴더 안에 `.env` 파일이 자동으로 생깁니다. **메모장으로 `.env` 파일을 열어서**
   이카운트 회사코드 / 사용자ID / API 인증키를 채워 넣고 저장합니다.
3. **`서버실행.bat`** 더블클릭 → 서버가 시작됩니다. 이 창을 닫으면 서버도 꺼지니 켜둔 채로 두세요.

이 아래 1~5번은 터미널 명령어로 직접 하고 싶으신 분들을 위한 안내입니다 (0번을 하셨다면 건너뛰어도 됩니다).

## 1. 설치

```bash
npm install
cp .env.example .env
```

`.env` 파일을 열어 아래 값을 채웁니다.

- `ECOUNT_COM_CODE` : 이카운트 회사코드(6자리)
- `ECOUNT_USER_ID` : API 호출용 사용자 ID
- `ECOUNT_API_CERT_KEY` : 이카운트 [Self-Customizing > 정보관리 > API 인증키발급]에서 발급
- `ECOUNT_USE_TEST_KEY` : 처음엔 `true`(테스트 키)로 시작 → 정상 동작 확인 후 `false`(정식 키)로 전환
- `ALLOWED_ORIGIN` : 주문 화면이 실제로 서빙되는 주소(운영 시 꼭 지정)

## 2. 실행

```bash
npm start
```

`http://localhost:4000/api/health` 접속해서 `{"ok":true,...}` 나오면 정상입니다.

## 3. 프론트엔드 연결

`hari-order-v4.html`의 관리자 화면 상단 "이카운트 API 연동" 패널에
이 서버 주소(예: `http://localhost:4000` 또는 배포 후 실제 도메인)를 입력하고
"실시간 동기화 사용"을 켜면, 이후부터:

- 주문 승인 → 이 서버의 `/api/orders/approve` 호출 → 이카운트에 판매전표 자동 생성
- 거래처 등록 → `/api/vendors` 호출 → 이카운트 거래처코드 자동 생성
- 품목 등록/단가 변경 → `/api/products` 호출 → 이카운트 품목코드/단가 동기화

기능이 꺼져 있으면 지금처럼 xlsx 다운로드 방식이 그대로 동작합니다(항상 병행 가능).

## 4. 반드시 확인해야 할 것

`server.js` 상단에도 적어뒀지만, **거래처 등록(`/api/vendors`)과 품목 등록(`/api/products`)의
실제 이카운트 엔드포인트 경로/파라미터명은 공개된 예제로는 100% 확정할 수 없어 추정으로 작성했습니다.**
이카운트 관리자 화면에서 제공하는 정식 OAPI 개발 문서(Self-Customizing > 정보관리 > API 인증키발급
페이지에서 링크 제공)를 열어 `ECOUNT_ENDPOINTS.saveVendor`, `ECOUNT_ENDPOINTS.saveProduct`의
경로와 `BulkDatas` 필드명이 맞는지 꼭 확인 후 실제 운영에 쓰세요.

판매전표 생성(`Sale/SaveSale`)과 재고 조회(`InventoryBalance/GetListInventoryBalanceStatusByLocation`)는
실사용 예제로 경로가 확인된 상태라 그대로 사용해도 됩니다.

## 5. 배포

간단하게는 Render, Railway, 또는 회사 내부 서버(cafe24 등)에 Node.js 앱으로 올리면 됩니다.
배포 후 `ALLOWED_ORIGIN`에 실제 주문 화면 주소를 넣어 아무 사이트나 이 프록시를 호출하지 못하게 막아주세요.
